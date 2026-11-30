/**
 * LARP Detector — background service worker.
 *
 * Holds the API key (never exposed to the page), owns the request queue,
 * the verdict cache, and all provider calls. The content script only does
 * DOM work and talks to this worker via runtime messages.
 */

import { callJev, providerApiKey, resolveModel } from '../lib/jev-client.js';
import { analyzeHeuristically } from '../lib/heuristics.js';
import { composeVerdict, shouldShow, sponsoredVerdict, DEFAULT_SENSITIVITY, COMPOSER_VERSION } from '../lib/verdict.js';

const STORAGE_KEYS = {
  settings: 'larp_settings', // everything except the API keys
  secrets: 'larp_secrets', // API keys only — never sent to content scripts
  cache: 'larp_verdict_cache',
  health: 'larp_provider_health', // storage.session: last provider failure, survives worker sleep
};
const SECRET_FIELDS = ['apiKey', 'openrouterApiKey'];

const DEFAULT_SETTINGS = {
  enabled: true,
  sensitivity: DEFAULT_SENSITIVITY,
  showGenuine: false,
  provider: 'typesafe',
  apiKey: '',
  openrouterApiKey: '',
  model: 'jev-latest',
};

const CACHE_LIMIT = 2000;
const PERSIST_DEBOUNCE_MS = 1500;
const PERSIST_BATCH_SIZE = 10;
const CONCURRENCY = 3;
/** Queued requests beyond this are dropped, oldest first — those posts are long scrolled past. */
const MAX_PENDING = 12;
const MAX_TEXT_CHARS = 2000;
const MAX_HEADLINE_CHARS = 200;
const MAX_MEDIA_CHARS = 400;

/**
 * Account-level failures: every call would fail the same way until the user
 * acts (bad key, no credits) or the rate limit resets, so stop calling the
 * provider for this long and serve heuristics instead.
 */
const BREAKER_MS = { 401: 10 * 60_000, 402: 10 * 60_000, 403: 10 * 60_000, 429: 60_000 };

/** Bump when the question set changes; invalidates the verdict cache. */
const TAX_VERSION = 'tax-5';
/** Cache key prefix: question set + composition rules (COMPOSER_VERSION). */
const CACHE_VERSION = `${TAX_VERSION}.c${COMPOSER_VERSION}`;

/** Verdicts produced because a provider call failed — shown, but never cached. */
const FALLBACK_SOURCE = 'heuristic-fallback';

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * The in-memory copy is authoritative once loaded. Every message handler waits
 * on ensureSettingsLoaded() first: a freshly woken worker would otherwise merge
 * a patch into DEFAULT_SETTINGS and write that over the stored settings (API
 * keys included).
 */
let settings = { ...DEFAULT_SETTINGS };
let settingsReady = null;

function ensureSettingsLoaded() {
  settingsReady ??= Promise.all([loadSettings(), loadHealth()]).catch((err) => {
    settingsReady = null;
    throw err;
  });
  return settingsReady;
}

async function loadSettings() {
  const stored = await chrome.storage.local.get([STORAGE_KEYS.settings, STORAGE_KEYS.secrets]);
  const saved = stored[STORAGE_KEYS.settings] || {};
  settings = { ...DEFAULT_SETTINGS, ...saved, ...(stored[STORAGE_KEYS.secrets] || {}) };
  // Earlier builds kept the keys inside larp_settings — move them out.
  if (SECRET_FIELDS.some((field) => field in saved)) await persistSettings();
}

function persistSettings() {
  const { apiKey, openrouterApiKey, ...rest } = settings;
  return chrome.storage.local.set({
    [STORAGE_KEYS.settings]: rest,
    [STORAGE_KEYS.secrets]: { apiKey, openrouterApiKey },
  });
}

async function saveSettings(patch) {
  await ensureSettingsLoaded();
  // A new key, provider, or model deserves a fresh try.
  const provider = (s) => `${engineTag(s)}\u0000${providerApiKey(s)}`;
  const providerBefore = provider(settings);
  for (const field of Object.keys(DEFAULT_SETTINGS)) {
    if (field in patch) settings = { ...settings, [field]: patch[field] };
  }
  await persistSettings();
  if (provider(settings) !== providerBefore) {
    stats.lastModel = null;
    setHealth(null);
  }
  broadcastSettings();
}

/** Settings as content scripts and the popup see them: key presence, never the keys. */
function publicSettings() {
  const { apiKey, openrouterApiKey, ...rest } = settings;
  return { ...rest, hasApiKey: Boolean(apiKey), hasOpenrouterApiKey: Boolean(openrouterApiKey) };
}

/**
 * Content scripts can't read chrome.storage (see restrictStorageAccess), so
 * the worker pushes state changes to open tabs. Tabs without our content
 * script reject the message; that's expected.
 */
async function broadcastToTabs(message) {
  try {
    for (const tab of await chrome.tabs.query({})) {
      if (tab.id != null) chrome.tabs.sendMessage(tab.id, message).catch(() => {});
    }
  } catch (err) {
    console.warn('[LARP] could not broadcast to tabs:', err);
  }
}

function broadcastSettings() {
  return broadcastToTabs({ type: 'SETTINGS_CHANGED', settings: publicSettings() });
}

/** Keep content scripts, which run next to LinkedIn's page, out of storage.local entirely. */
function restrictStorageAccess() {
  try {
    chrome.storage.local
      .setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })
      ?.catch((err) => console.warn('[LARP] setAccessLevel failed:', err));
  } catch (err) {
    console.warn('[LARP] setAccessLevel failed:', err);
  }
}

/** Content scripts may ask for verdicts and public settings — nothing else. */
const CONTENT_SCRIPT_MESSAGES = new Set(['ANALYZE_POST', 'GET_SETTINGS']);

// The sender URL is what tells an extension page from a content script: a
// content script reports the page it runs in (linkedin.com), an extension page
// its own chrome-extension:// or moz-extension:// URL. `sender.tab` cannot be
// used — the options page opens in a tab (options_ui.open_in_tab).
function isExtensionPage(sender) {
  return (
    sender?.id === chrome.runtime.id &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(chrome.runtime.getURL(''))
  );
}

// ---------------------------------------------------------------------------
// Verdict cache — keyed by a hash of (post text + author headline)
// ---------------------------------------------------------------------------

const cache = new Map(); // key -> { verdict, ts, model } (insertion order = LRU)
let cacheReady = null;
let persistTimer = null;
let dirtyWrites = 0;
/** Bumped by CLEAR_CACHE so requests already in flight don't write back. */
let cacheGeneration = 0;

function fnv1a(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/**
 * Who produced a verdict. Switching provider, model, or going from mock/no-key
 * to a real key must not serve verdicts from the other engine.
 */
function engineTag(s) {
  if (s.provider === 'mock' || !providerApiKey(s)) return 'heuristic';
  const provider = s.provider || 'typesafe';
  return `${provider}:${resolveModel(provider, s.model)}`;
}

function cacheKey({ post_text, author_headline, media }, s) {
  // CACHE_VERSION rejects verdicts cached under older questions or rules — the
  // composer requires the new nouls and old answers fail the missing-noul
  // check, which would silently disable badges for every cached post.
  return `${CACHE_VERSION}:${engineTag(s)}:${fnv1a(`${author_headline || ''}\u0000${post_text || ''}\u0000${media || ''}`)}`;
}

function ensureCacheLoaded() {
  cacheReady ??= loadCache().catch((err) => {
    cacheReady = null;
    throw err;
  });
  return cacheReady;
}

async function loadCache() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.cache);
  const obj = stored[STORAGE_KEYS.cache] || {};
  let dropped = 0;
  // Insert oldest first so Map iteration order tracks LRU eviction order.
  const entries = Object.entries(obj).sort((a, b) => (a[1]?.ts || 0) - (b[1]?.ts || 0));
  for (const [k, v] of entries) {
    // Entries from an older key format or question set can never be hit again.
    if (k.startsWith(`${CACHE_VERSION}:`) && v?.verdict?.source !== FALLBACK_SOURCE) cache.set(k, v);
    else dropped++;
  }
  if (dropped) persistCacheSoon();
}

function pruneCache() {
  while (cache.size > CACHE_LIMIT) {
    cache.delete(cache.keys().next().value);
  }
}

function flushCache() {
  clearTimeout(persistTimer);
  persistTimer = null;
  dirtyWrites = 0;
  chrome.storage.local
    .set({ [STORAGE_KEYS.cache]: Object.fromEntries(cache) })
    .catch((err) => console.warn('[LARP] could not persist verdict cache:', err));
}

function persistCacheSoon() {
  // Prune now, not in the timer: MV3 can kill the worker before it fires.
  pruneCache();
  dirtyWrites++;
  // Continuous scrolling can keep resetting the debounce timer; flush every
  // PERSIST_BATCH_SIZE writes so verdicts aren't lost if MV3 suspends the worker.
  if (dirtyWrites >= PERSIST_BATCH_SIZE) {
    flushCache();
    return;
  }
  clearTimeout(persistTimer);
  persistTimer = setTimeout(flushCache, PERSIST_DEBOUNCE_MS);
}

// ---------------------------------------------------------------------------
// Queue — concurrency cap + in-flight dedupe
// ---------------------------------------------------------------------------

let active = 0;
const pending = [];
/** What a request dropped from the queue resolves to; the tab asks again if the post is still on screen. */
const DROPPED = Symbol('dropped');

/**
 * Newest first: on a fast scroll the posts on screen were requested last, so
 * a FIFO would judge everything already scrolled past before them. The
 * oldest requests beyond MAX_PENDING are dropped outright.
 */
function enqueue(fn) {
  return new Promise((resolve, reject) => {
    pending.push({ fn, resolve, reject });
    while (pending.length > MAX_PENDING) pending.shift().resolve(DROPPED);
    pump();
  });
}

function pump() {
  while (active < CONCURRENCY && pending.length > 0) {
    const { fn, resolve, reject } = pending.pop();
    active++;
    fn()
      .then(resolve, reject)
      .finally(() => {
        active--;
        pump();
      });
  }
}

const inflight = new Map(); // cacheKey -> Promise<verdict>

// ---------------------------------------------------------------------------
// Session stats
// ---------------------------------------------------------------------------

const stats = {
  sessionCalls: 0,
  sessionFallbacks: 0,
  lastModel: null,
  lastError: null,
  startedAt: Date.now(),
};

// ---------------------------------------------------------------------------
// Provider health — circuit breaker and the visible error
// ---------------------------------------------------------------------------

/**
 * The last provider failure: { engine, status, message, detail, at, until }.
 * `until` is when the breaker closes again (0 for transient errors, which
 * never open it). Kept in storage.session so the popup still sees it after
 * the worker sleeps, and mirrored on the toolbar icon.
 */
let health = null;
let healthTimer = null;

function scheduleHealthIconClear(h) {
  clearTimeout(healthTimer);
  healthTimer = null;
  if (!h?.until) return;
  const remaining = h.until - Date.now();
  if (remaining <= 0) return;
  healthTimer = setTimeout(() => {
    healthTimer = null;
    showHealthOnIcon(health);
  }, remaining);
  healthTimer.unref?.();
}

async function loadHealth() {
  try {
    const stored = await chrome.storage.session?.get(STORAGE_KEYS.health);
    health = stored?.[STORAGE_KEYS.health] || null;
  } catch {
    health = null;
  }
  showHealthOnIcon(health);
  scheduleHealthIconClear(health);
}

function setHealth(next) {
  const changed = Boolean(health) !== Boolean(next) || health?.until !== next?.until || health?.message !== next?.message;
  health = next;
  if (!changed) return;
  try {
    const session = chrome.storage.session;
    (next ? session?.set({ [STORAGE_KEYS.health]: next }) : session?.remove(STORAGE_KEYS.health))?.catch(() => {});
  } catch {
    // storage.session unavailable: the in-memory copy still drives the breaker
  }
  showHealthOnIcon(next);
  scheduleHealthIconClear(next);
}

/** A red "!" on the toolbar icon while the breaker is open; the tooltip says why. */
function showHealthOnIcon(h) {
  const action = chrome.action;
  if (!action) return;
  const open = Boolean(h?.until && h.until > Date.now());
  try {
    action.setBadgeText({ text: open ? '!' : '' })?.catch?.(() => {});
    if (open) action.setBadgeBackgroundColor({ color: '#d93025' })?.catch?.(() => {});
    action.setTitle({ title: open ? `LARP Detector — ${h.message}` : 'LARP Detector' })?.catch?.(() => {});
  } catch {
    // action API missing (tests) — the popup still shows the error
  }
}

function describeProviderError(err) {
  switch (err?.status) {
    case 401:
    case 403:
      return `API key rejected (HTTP ${err.status}) — check it in Options`;
    case 402:
      return 'Provider account is out of credits (HTTP 402)';
    case 429:
      return 'Rate limited by the provider (HTTP 429)';
    default:
      return err?.message || String(err);
  }
}

function recordProviderFailure(err, engine) {
  const cooldown = BREAKER_MS[err?.status];
  const now = Date.now();
  setHealth({
    engine,
    status: err?.status || 0,
    message: describeProviderError(err),
    detail: String(err?.message || err).slice(0, 300),
    at: now,
    until: cooldown ? now + Math.max(cooldown, err.retryAfterMs || 0) : 0,
  });
}

function breakerOpen(engine) {
  return Boolean(health && health.engine === engine && health.until > Date.now());
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------

function heuristicFallback(post, error) {
  stats.sessionFallbacks++;
  const result = analyzeHeuristically(post);
  if (!result) return null;
  return { ...result, source: FALLBACK_SOURCE, error };
}

function normalizePost(post) {
  return {
    post_text: String(post?.post_text || '').slice(0, MAX_TEXT_CHARS),
    author_headline: String(post?.author_headline || '').slice(0, MAX_HEADLINE_CHARS),
    media: String(post?.media || '').slice(0, MAX_MEDIA_CHARS),
  };
}

/**
 * `s` is a settings snapshot, so a call queued under one engine can't run
 * under another. `bypassBreaker` is for the options page's Test connection,
 * which must reach the provider even while the breaker is open.
 */
async function analyzeRaw(post, s, { bypassBreaker = false } = {}) {
  const input = normalizePost(post);
  // Provider chosen in settings; heuristics double as mock mode and fallback.
  if (s.provider === 'mock' || !providerApiKey(s)) {
    const result = analyzeHeuristically(input);
    if (!result) return null;
    return { ...result, source: 'heuristic' };
  }

  const engine = engineTag(s);
  if (!bypassBreaker && breakerOpen(engine)) return heuristicFallback(input, health.message);

  try {
    const result = await callJev(input, s);
    stats.sessionCalls++;
    stats.lastModel = result.model;
    stats.lastError = null;
    if (health?.engine === engine) setHealth(null);
    return { ...result, source: 'jev' };
  } catch (err) {
    stats.lastError = err.message || String(err);
    console.warn('[LARP] Jev call failed, falling back to heuristics:', err);
    recordProviderFailure(err, engine);
    return heuristicFallback(input, health.message);
  }
}

async function analyzePost(post) {
  if (!post || typeof post !== 'object') return null;
  if (post.isPromoted) {
    return { verdict: sponsoredVerdict(), show: true, cached: false };
  }
  const input = normalizePost(post);
  if (input.post_text.trim().length < 20) {
    return null; // nothing to judge
  }

  await ensureCacheLoaded();
  const snapshot = settings;
  const key = cacheKey(input, snapshot);

  const generation = cacheGeneration;
  let entry = cache.get(key);
  const wasCached = Boolean(entry);
  if (entry) {
    // Refresh LRU position.
    cache.delete(key);
    cache.set(key, entry);
  } else {
    if (!inflight.has(key)) {
      const promise = enqueue(() => analyzeRaw(input, snapshot))
        .then((result) => {
          if (result === DROPPED) return DROPPED;
          if (!result) return null;
          const verdict = composeVerdict(result.answers, {
            model: result.model,
            usage: result.usage,
            source: result.source,
          });
          if (!verdict) return null;
          const next = { verdict, ts: Date.now(), model: result.model };
          // A fallback verdict means the provider hiccuped; caching it would pin
          // the noisy heuristic answer to this post long after the provider recovers.
          if (verdict.source !== FALLBACK_SOURCE && generation === cacheGeneration) {
            cache.delete(key);
            cache.set(key, next);
            persistCacheSoon();
          }
          return next;
        })
        .finally(() => {
          if (inflight.get(key) === promise) inflight.delete(key);
        });
      inflight.set(key, promise);
    }
    entry = await inflight.get(key);
    if (entry === DROPPED) return { verdict: null, show: false, cached: false, dropped: true };
  }

  if (!entry?.verdict) return null;
  return { verdict: entry.verdict, show: shouldShow(entry.verdict, settings), cached: wasCached };
}

/** Small sample used by the "Test connection" button in options. */
const TEST_POST = {
  post_text:
    "I'm thrilled to announce I woke up at 4am to buy a lukewarm coffee, and that coffee taught me more about leadership than my MBA. Here's what it taught me about disruption. Agree?",
  author_headline: 'Visionary Founder | Disruptor | Keynote Speaker | Top Voice',
};

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (!isExtensionPage(sender) && !CONTENT_SCRIPT_MESSAGES.has(msg?.type)) {
        sendResponse({ ok: false, error: `${msg?.type} is not available from this context` });
        return;
      }
      await ensureSettingsLoaded(); // SW may have restarted; settings live in storage

      switch (msg?.type) {
        case 'ANALYZE_POST': {
          const result = await analyzePost(msg.post);
          sendResponse({ ok: true, ...(result || { verdict: null, show: false }) });
          break;
        }

        case 'GET_SETTINGS': {
          sendResponse({ ok: true, settings: publicSettings() });
          break;
        }

        case 'GET_SECRETS': {
          // Options page only — it needs the keys to show and edit them.
          const { apiKey, openrouterApiKey } = settings;
          sendResponse({ ok: true, secrets: { apiKey, openrouterApiKey } });
          break;
        }

        case 'SET_SETTINGS': {
          await saveSettings(msg.patch || {});
          sendResponse({ ok: true, settings: publicSettings() });
          break;
        }

        case 'GET_STATS': {
          await ensureCacheLoaded();
          showHealthOnIcon(health);
          sendResponse({
            ok: true,
            stats: {
              ...stats,
              cacheSize: cache.size,
              settings: publicSettings(),
              // Only the current engine's failure is relevant to what the user sees now.
              health: health?.engine === engineTag(settings) ? { ...health, open: breakerOpen(health.engine) } : null,
            },
          });
          break;
        }

        case 'CLEAR_CACHE': {
          await ensureCacheLoaded(); // else the pending load would repopulate what we just cleared
          cacheGeneration++;
          inflight.clear();
          clearTimeout(persistTimer);
          persistTimer = null;
          dirtyWrites = 0;
          cache.clear();
          await chrome.storage.local.remove(STORAGE_KEYS.cache);
          broadcastToTabs({ type: 'CACHE_CLEARED' });
          sendResponse({ ok: true });
          break;
        }

        case 'TEST_PROVIDER': {
          const started = performance.now();
          const result = await analyzeRaw(msg.post || TEST_POST, settings, { bypassBreaker: true });
          const verdict = result
            ? composeVerdict(result.answers, {
                model: result.model,
                usage: result.usage,
                source: result.source,
              })
            : null;
          sendResponse({
            ok: true,
            latencyMs: Math.round(performance.now() - started),
            model: result?.model ?? null,
            source: result?.source ?? null,
            error: result?.error ?? null, // set when the provider failed and heuristics answered
            verdict,
          });
          break;
        }

        default:
          sendResponse({ ok: false, error: `Unknown message type: ${msg?.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err.message || String(err) });
    }
  })();
  return true; // async sendResponse
});

// ---------------------------------------------------------------------------

restrictStorageAccess();
ensureSettingsLoaded();
ensureCacheLoaded();
