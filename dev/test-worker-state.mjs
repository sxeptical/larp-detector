/**
 * Regression tests for the service worker's state handling, each against a
 * freshly "woken" worker (new module instance, mocked chrome + fetch):
 *
 *   node dev/test-worker-state.mjs
 *
 *  - a cold-start SET_SETTINGS must not overwrite stored settings or API keys
 *  - provider failures are never cached; a recovered provider is consulted again
 *  - the cache is keyed per engine (mock/no-key vs provider+model)
 *  - old-format and fallback cache entries are dropped on load
 *  - API keys live in their own storage key and never reach content scripts
 *  - a rejected key / rate limit opens a circuit breaker that survives worker sleep
 *  - the queue serves the newest request first and drops the oldest overflow
 */

const EXT_ID = 'test-ext';
const EXT_URL = `chrome-extension://${EXT_ID}/`;
const EXTENSION_PAGE = { id: EXT_ID, url: `${EXT_URL}ui/popup.html` };
const CONTENT_SCRIPT = { id: EXT_ID, url: 'https://www.linkedin.com/feed/', tab: { id: 7 } };

const nouls = (overrides = {}) => ({
  work_shown: 0.9,
  image_crafted: 0.05,
  stat_farming: 0.05,
  grandiose_claims: 0.05,
  technical_specifics: 0.9,
  headline_larp: 0.05,
  headline_supported: 0.9,
  is_ai_written: 0.05,
  verifiable_story: 0.9,
  borrowed_content: 0.05,
  virtue_performance: 0.02,
  news_report: 0.05,
  is_narrative: 0.2,
  plain_update: 0.05,
  sensitive_context: 0.02,
  is_satire: 0.02,
  manufactured_villain: 0.02,
  humblebrag: 0.02,
  basking: 0.02,
  ...overrides,
});

const jevResponse = () => ({
  model: 'jev-1.13.0',
  answers: {
    ...Object.fromEntries(Object.entries(nouls()).map(([k, v]) => [k, { type: 'noul', noul: v }])),
    larp_intensity: { type: 'score', score: 0, probabilities: { 0: 0.9 }, confidence: 0.9 },
  },
  usage: {},
});

const POST = {
  urn: 'x',
  post_text:
    'We shaved 400ms off p99 checkout latency. Root cause: a sequential scan on a 40M row postgres table, fixed with a compound index.',
  author_headline: 'Staff Engineer',
};

console.warn = () => {}; // the worker warns about the failures we inject on purpose

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, condition, extra = '') {
  if (!condition) failures++;
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${extra ? `  — ${extra}` : ''}`);
}

/**
 * Run `promise`, but turn a hang into a descriptive failure instead of a stuck
 * suite. Used where a regression would otherwise leave a promise parked forever.
 */
async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Give the worker's message handler room to reach its next decision without
 * relying on wall-clock time. Draining microtasks is an *ordering* guarantee
 * (the queue is emptied to exhaustion before the next macrotask), so a loaded
 * machine can only make this slower, never change its outcome. A handful of
 * timer turns covers handlers that await storage (setTimeout-based mocks).
 */
async function flushWorkerTurns({ turns = 25 } = {}) {
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

let runId = 0;

/** Install fresh chrome/fetch mocks, import a new worker instance, return helpers. */
async function wake({ stored = {}, session = new Map(), latencyMs = 0, providerOk = true, failStatus = 401 } = {}) {
  const store = new Map(Object.entries(structuredClone(stored)));
  const env = { providerOk, failStatus, fetchCalls: 0, tabMessages: [], handler: null, session, badge: { text: '', title: '' } };

  globalThis.fetch = async () => {
    env.fetchCalls++;
    return env.providerOk
      ? new Response(JSON.stringify(jevResponse()), { status: 200 })
      : new Response('nope', { status: env.failStatus });
  };

  globalThis.chrome = {
    storage: {
      local: {
        get: async (keys) => {
          await delay(latencyMs);
          const list = typeof keys === 'string' ? [keys] : keys;
          return Object.fromEntries(list.filter((k) => store.has(k)).map((k) => [k, structuredClone(store.get(k))]));
        },
        set: async (obj) => {
          await delay(latencyMs);
          for (const [k, v] of Object.entries(obj)) store.set(k, structuredClone(v));
        },
        remove: async (k) => {
          for (const key of [].concat(k)) store.delete(key);
        },
        setAccessLevel: async () => {},
      },
      session: {
        get: async (key) => (session.has(key) ? { [key]: structuredClone(session.get(key)) } : {}),
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) session.set(k, structuredClone(v));
        },
        remove: async (key) => {
          session.delete(key);
        },
      },
    },
    action: {
      setBadgeText: async ({ text }) => {
        env.badge.text = text;
      },
      setBadgeBackgroundColor: async () => {},
      setTitle: async ({ title }) => {
        env.badge.title = title;
      },
    },
    tabs: {
      query: async () => [{ id: 7 }],
      sendMessage: async (id, message) => {
        env.tabMessages.push({ id, message });
      },
    },
    runtime: {
      id: EXT_ID,
      getURL: (path) => `${EXT_URL}${path}`,
      onMessage: { addListener: (fn) => (env.handler = fn) },
    },
  };

  await import(`../background/service-worker.js?wake=${++runId}`);
  env.store = store;
  env.call = (message, sender = EXTENSION_PAGE) =>
    new Promise((resolve) => env.handler(message, sender, resolve));
  return env;
}

const LIVE_SETTINGS = {
  enabled: true,
  sensitivity: 3,
  showGenuine: true,
  provider: 'typesafe',
  model: 'jev-latest',
};
const KEYS = { apiKey: 'ts_REAL_KEY', openrouterApiKey: 'sk-or-REAL_KEY' };

/** Storage as written by the current build, and by earlier builds (keys inside larp_settings). */
const LAYOUTS = {
  current: (settings) => ({ larp_settings: settings, larp_secrets: KEYS }),
  legacy: (settings) => ({ larp_settings: { ...settings, ...KEYS } }),
};

for (const [layout, seed] of Object.entries(LAYOUTS)) {
  // 1. Cold start ------------------------------------------------------------
  {
    const w = await wake({ latencyMs: 25, stored: seed(LIVE_SETTINGS) });
    const res = await w.call({ type: 'SET_SETTINGS', patch: { sensitivity: 2 } }); // first message, load still in flight
    // No sleep: SET_SETTINGS only responds after persistSettings() has awaited the
    // storage write, so the store is already up to date here.
    const saved = w.store.get('larp_settings');
    const keys = { ...w.store.get('larp_secrets'), ...saved }; // wherever this build keeps them
    check(`[${layout}] cold SET_SETTINGS keeps the patch`, saved.sensitivity === 2 && res.settings.sensitivity === 2);
    check(`[${layout}] cold SET_SETTINGS keeps other stored settings`, saved.showGenuine === true && saved.provider === 'typesafe');
    check(`[${layout}] cold SET_SETTINGS keeps the API keys`, keys.apiKey === KEYS.apiKey && keys.openrouterApiKey === KEYS.openrouterApiKey);
  }

  // 2. Provider failures are not cached --------------------------------------
  // (400: a one-off failure. 401/403/429 open the circuit breaker — see 7.)
  {
    const w = await wake({ stored: seed({ ...LIVE_SETTINGS, sensitivity: 0 }), providerOk: false, failStatus: 400 });
    const first = await w.call({ type: 'ANALYZE_POST', post: POST }, CONTENT_SCRIPT);
    check(`[${layout}] provider failure still yields a (fallback) verdict`, first.ok && first.verdict?.source === 'heuristic-fallback');
    w.providerOk = true;
    const second = await w.call({ type: 'ANALYZE_POST', post: POST }, CONTENT_SCRIPT);
    check(`[${layout}] fallback verdict was not cached`, second.cached === false);
    check(`[${layout}] recovered provider is consulted again`, second.verdict?.source === 'jev', second.verdict?.source);
    const third = await w.call({ type: 'ANALYZE_POST', post: POST }, CONTENT_SCRIPT);
    check(`[${layout}] real Jev verdicts are cached`, third.cached === true && w.fetchCalls === 2, `fetchCalls=${w.fetchCalls}`);
  }
}

// 3. Cache is per engine ----------------------------------------------------
{
  const w = await wake({ stored: { larp_settings: { ...LIVE_SETTINGS, sensitivity: 0 }, larp_secrets: { apiKey: '', openrouterApiKey: '' } } });
  const noKey = await w.call({ type: 'ANALYZE_POST', post: POST }, CONTENT_SCRIPT);
  check('no key → heuristic verdict', noKey.verdict?.source === 'heuristic');
  const again = await w.call({ type: 'ANALYZE_POST', post: POST }, CONTENT_SCRIPT);
  check('heuristic verdicts are cached for that engine', again.cached === true);

  await w.call({ type: 'SET_SETTINGS', patch: { apiKey: KEYS.apiKey } });
  const withKey = await w.call({ type: 'ANALYZE_POST', post: POST }, CONTENT_SCRIPT);
  check('adding a key does not reuse the keyless verdict', withKey.cached === false && withKey.verdict?.source === 'jev');

  await w.call({ type: 'SET_SETTINGS', patch: { model: 'jev-1.13.0' } });
  const pinned = await w.call({ type: 'ANALYZE_POST', post: POST }, CONTENT_SCRIPT);
  check('pinning a model does not reuse the jev-latest verdict', pinned.cached === false);
}

// 4. Stale cache entries are dropped on load ---------------------------------
{
  const fresh = { verdict: { kind: 'larp', label: 'LARP', score: 3, pct: 80, source: 'jev', details: [] }, ts: 1, model: 'm' };
  const w = await wake({
    stored: {
      larp_settings: LIVE_SETTINGS,
      larp_verdict_cache: {
        'tax-5-abc123': { ...fresh, verdict: { ...fresh.verdict, source: 'heuristic-fallback' } }, // old key format
        'tax-5.c2:typesafe:jev-latest:stale': fresh, // older composer rules
        'tax-5.c3:typesafe:jev-latest:good': fresh,
        'tax-5.c3:typesafe:jev-latest:bad': { ...fresh, verdict: { ...fresh.verdict, source: 'heuristic-fallback' } },
        'tax-2:typesafe:jev-latest:old': fresh, // older question set
      },
    },
  });
  const stats = await w.call({ type: 'GET_STATS' });
  check('cache load keeps only current-format, non-fallback entries', stats.stats.cacheSize === 1, `cacheSize=${stats.stats.cacheSize}`);
}

// 4b. Cold-start CLEAR_CACHE waits for the single boot cache load ------------
{
  const fresh = { verdict: { kind: 'larp', label: 'LARP', score: 3, pct: 80, source: 'jev', details: [] }, ts: 1, model: 'm' };
  const w = await wake({
    latencyMs: 30,
    stored: {
      larp_settings: LIVE_SETTINGS,
      larp_verdict_cache: { 'tax-5.c3:typesafe:jev-latest:good': fresh },
    },
  });
  // Fire CLEAR_CACHE immediately while boot's cache load is still in flight
  await w.call({ type: 'CLEAR_CACHE' });
  await delay(50);
  const stats = await w.call({ type: 'GET_STATS' });
  check('cold-start CLEAR_CACHE is not repopulated by boot cache load', stats.stats.cacheSize === 0, `cacheSize=${stats.stats.cacheSize}`);
}

// 5. Keys stay out of content scripts ----------------------------------------
{
  // Legacy layout: keys inside larp_settings
  const w = await wake({ stored: { larp_settings: { ...LIVE_SETTINGS, ...KEYS } } });
  const got = await w.call({ type: 'GET_SETTINGS' }, CONTENT_SCRIPT);
  const blob = JSON.stringify(got);
  check('GET_SETTINGS for a content script has no key material', !blob.includes('REAL_KEY'));
  check('...but reports that keys are set', got.settings.hasApiKey === true && got.settings.hasOpenrouterApiKey === true);
  check('legacy keys migrated out of larp_settings', !('apiKey' in w.store.get('larp_settings')) && w.store.get('larp_secrets')?.apiKey === KEYS.apiKey);

  const secretsFromCs = await w.call({ type: 'GET_SECRETS' }, CONTENT_SCRIPT);
  check('GET_SECRETS refused for a content script', secretsFromCs.ok === false && !JSON.stringify(secretsFromCs).includes('REAL_KEY'));
  const setFromCs = await w.call({ type: 'SET_SETTINGS', patch: { apiKey: 'attacker' } }, CONTENT_SCRIPT);
  check('SET_SETTINGS refused for a content script', setFromCs.ok === false && w.store.get('larp_secrets').apiKey === KEYS.apiKey);
  const secretsFromOptions = await w.call({ type: 'GET_SECRETS' });
  check('GET_SECRETS works for extension pages', secretsFromOptions.ok && secretsFromOptions.secrets.apiKey === KEYS.apiKey);
  // options_ui.open_in_tab: the options page messages from inside a tab.
  const optionsInTab = await w.call({ type: 'GET_SECRETS' }, { id: EXT_ID, url: `${EXT_URL}ui/options.html`, tab: { id: 3 } });
  check('options page opened in a tab counts as an extension page', optionsInTab.ok && optionsInTab.secrets.apiKey === KEYS.apiKey);
  const foreignExt = await w.call({ type: 'GET_SECRETS' }, { id: 'other-ext', url: `${EXT_URL}ui/options.html` });
  check('foreign extension id is refused for GET_SECRETS', foreignExt.ok === false && !JSON.stringify(foreignExt).includes('REAL_KEY'));

  const stats = await w.call({ type: 'GET_STATS' });
  check('GET_STATS has no key material', !JSON.stringify(stats).includes('REAL_KEY'));

  w.tabMessages.length = 0;
  await w.call({ type: 'SET_SETTINGS', patch: { sensitivity: 1 } });
  const pushed = w.tabMessages.find((m) => m.message.type === 'SETTINGS_CHANGED');
  check('settings changes are pushed to tabs', pushed?.message.settings.sensitivity === 1);
  check('...without key material', !JSON.stringify(w.tabMessages).includes('REAL_KEY'));

  w.tabMessages.length = 0;
  await w.call({ type: 'CLEAR_CACHE' });
  const cleared = w.tabMessages.find((m) => m.message.type === 'CACHE_CLEARED');
  check('CLEAR_CACHE notifies open tabs', Boolean(cleared));
}

// 6. CLEAR_CACHE in-flight guard ---------------------------------------------
// Every wait here is on an observable state change (a fetch being issued, a
// promise settling) plus explicit microtask/timer-turn flushes — never a fixed
// millisecond sleep — so a loaded machine cannot reorder the sequence into a
// false failure.
{
  const w = await wake({ stored: { larp_settings: { ...LIVE_SETTINGS, sensitivity: 0 }, larp_secrets: KEYS } });
  const resolvers = [];
  let fetchWaiter = null;
  /** Resolve as soon as the *next* fetch is issued. Register it before triggering. */
  const nextFetchCall = () => new Promise((resolve) => { fetchWaiter = resolve; });

  globalThis.fetch = () => {
    w.fetchCalls++;
    // A third fetch means request 3 failed to dedupe. Fail it immediately instead
    // of parking it: an extra parked promise deadlocks the block, and used to
    // crash it as `resolvers[1] is not a function`, hiding the real assertion.
    if (w.fetchCalls > 2) {
      return Promise.resolve(new Response('unexpected extra fetch', { status: 500 }));
    }
    const parked = new Promise((resolve) => {
      resolvers.push(() => resolve(new Response(JSON.stringify(jevResponse()), { status: 200 })));
    });
    if (fetchWaiter) { const fire = fetchWaiter; fetchWaiter = null; fire(); }
    return parked;
  };

  /** Release a parked fetch, or fail with a message that names the problem. */
  const release = (index) => {
    if (typeof resolvers[index] !== 'function') {
      throw new Error(`expected a parked fetch #${index + 1}, saw ${resolvers.length} fetch call(s)`);
    }
    resolvers[index]();
  };

  try {
    // Start request 1 (in flight) and wait for its fetch to be issued.
    const f1 = nextFetchCall();
    const p1 = w.call({ type: 'ANALYZE_POST', post: POST }, CONTENT_SCRIPT);
    await withTimeout(f1, 5000, 'fetch #1 to be issued');
    check('request 1 started fetch #1', w.fetchCalls === 1, `fetchCalls=${w.fetchCalls}`);

    // Clear cache while request 1 is in flight, then start request 2 for the same post
    await w.call({ type: 'CLEAR_CACHE' });
    const f2 = nextFetchCall();
    const p2 = w.call({ type: 'ANALYZE_POST', post: POST }, CONTENT_SCRIPT);
    await withTimeout(f2, 5000, 'fetch #2 to be issued after CLEAR_CACHE');
    check('request 2 started fetch #2 after CLEAR_CACHE', w.fetchCalls === 2, `fetchCalls=${w.fetchCalls}`);

    // Finish request 1 first — its .finally() must NOT delete request 2 from inflight
    release(0);
    await withTimeout(p1, 5000, 'request 1 to settle');
    const statsMid = await w.call({ type: 'GET_STATS' });
    check('pre-clear in-flight request does not write back to cache', statsMid.stats.cacheSize === 0);

    // Request 3 arrives while request 2 is still in flight — must dedupe onto request 2.
    // A deduped request 3 can neither settle (its fetch is still parked) nor issue a
    // fetch; a regressed one does one of those two things. Waiting for either
    // observable means no sleep is needed and no load can flip the result.
    let p3Settled = false;
    const p3 = w.call({ type: 'ANALYZE_POST', post: POST }, CONTENT_SCRIPT);
    p3.then(() => { p3Settled = true; }, () => { p3Settled = true; });
    await flushWorkerTurns();
    check('settled pre-clear request did not evict request 2 from inflight',
          w.fetchCalls === 2 && !p3Settled,
          `fetchCalls=${w.fetchCalls} p3Settled=${p3Settled}`);

    release(1);
    const [r2, r3] = await withTimeout(Promise.all([p2, p3]), 5000, 'request 2 and request 3 to settle');
    check("request 3 shared request 2's verdict (deduped, did not re-fetch)",
          Boolean(r2.verdict) && r2.verdict === r3.verdict,
          `same=${r2.verdict === r3.verdict}`);

    const statsAfter = await w.call({ type: 'GET_STATS' });
    check('post-clear request writes to cache once settled', statsAfter.stats.cacheSize === 1);
  } catch (err) {
    // A regression must read as a failure, never as a crash or a hung suite.
    check('CLEAR_CACHE in-flight guard block ran to completion', false, err.message);
  }
}

// 7. Circuit breaker ----------------------------------------------------------
{
  const session = new Map();
  const stored = { larp_settings: { ...LIVE_SETTINGS, sensitivity: 0 }, larp_secrets: KEYS };
  const w = await wake({ stored, session, providerOk: false, failStatus: 401 });
  const other = { ...POST, post_text: `${POST.post_text} A second, different post.` };

  const first = await w.call({ type: 'ANALYZE_POST', post: POST }, CONTENT_SCRIPT);
  check('401 → heuristic fallback verdict', first.verdict?.source === 'heuristic-fallback');
  await w.call({ type: 'ANALYZE_POST', post: other }, CONTENT_SCRIPT);
  await w.call({ type: 'ANALYZE_POST', post: POST }, CONTENT_SCRIPT); // the rescan of an uncached fallback
  check('after a 401 the breaker stops further provider calls', w.fetchCalls === 1, `fetchCalls=${w.fetchCalls}`);
  check('the toolbar icon shows the error', w.badge.text === '!' && /API key rejected/.test(w.badge.title), JSON.stringify(w.badge));
  const stats = await w.call({ type: 'GET_STATS' });
  check('GET_STATS reports the open breaker', stats.stats.health?.open === true && stats.stats.health.status === 401);
  check('the failure is kept in storage.session', session.get('larp_provider_health')?.status === 401);

  // Worker sleeps and wakes: the breaker and the error come back from storage.session
  const woken = await wake({ stored: Object.fromEntries(w.store), session, providerOk: false, failStatus: 401 });
  await woken.call({ type: 'ANALYZE_POST', post: other }, CONTENT_SCRIPT);
  check('the breaker survives the worker sleeping', woken.fetchCalls === 0, `fetchCalls=${woken.fetchCalls}`);
  check('the toolbar icon is restored on wake while breaker is open', woken.badge.text === '!');
  const wokenStats = await woken.call({ type: 'GET_STATS' });
  check('...and so does the error the popup shows', /API key rejected/.test(wokenStats.stats.health?.message || ''));

  const test = await woken.call({ type: 'TEST_PROVIDER' });
  check('Test connection bypasses the breaker and reports the error', woken.fetchCalls === 1 && /API key rejected/.test(test.error || ''));

  // A new key closes the breaker and clears the icon
  woken.providerOk = true;
  await woken.call({ type: 'SET_SETTINGS', patch: { apiKey: 'ts_NEW_KEY' } });
  check('a new key clears the error', woken.badge.text === '' && !session.has('larp_provider_health'));
  const after = await woken.call({ type: 'ANALYZE_POST', post: other }, CONTENT_SCRIPT);
  check('...and the provider is called again', after.verdict?.source === 'jev' && woken.fetchCalls === 2);

  // An expired breaker clears the toolbar icon on wake/stats
  const expiredSession = new Map([
    ['larp_provider_health', { engine: 'typesafe:jev-latest', status: 401, message: 'API key rejected', at: Date.now() - 10_000, until: Date.now() - 1000 }],
  ]);
  const expired = await wake({ stored: Object.fromEntries(w.store), session: expiredSession, providerOk: true });
  await expired.call({ type: 'GET_STATS' });
  check('expired breaker does not show the toolbar "!" badge', expired.badge.text === '');

  // Transient failures fall back without opening the breaker
  const t = await wake({ stored, providerOk: false, failStatus: 400 });
  await t.call({ type: 'ANALYZE_POST', post: POST }, CONTENT_SCRIPT);
  await t.call({ type: 'ANALYZE_POST', post: other }, CONTENT_SCRIPT);
  check('a one-off failure does not open the breaker', t.fetchCalls === 2 && t.badge.text === '');
  t.providerOk = true;
  await t.call({ type: 'ANALYZE_POST', post: POST }, CONTENT_SCRIPT);
  const tStats = await t.call({ type: 'GET_STATS' });
  check('a success clears the last error', tStats.stats.health === null);
}

// 8. Queue order, overflow, and input clamping --------------------------------
{
  const w = await wake({ stored: { larp_settings: { ...LIVE_SETTINGS, sensitivity: 0 }, larp_secrets: KEYS } });
  const served = [];
  const release = [];
  globalThis.fetch = (url, opts) =>
    new Promise((resolve) => {
      served.push(JSON.parse(opts.body).state);
      release.push(() => resolve(new Response(JSON.stringify(jevResponse()), { status: 200 })));
    });
  const post = (n) => ({ ...POST, post_text: `Post number ${n}: ${POST.post_text}` });
  const responses = [];
  for (let n = 0; n < 16; n++) responses.push(w.call({ type: 'ANALYZE_POST', post: post(n) }, CONTENT_SCRIPT));
  await flushWorkerTurns();
  check('three requests run at once', served.length === 3);

  // 13 queued behind them, room for 12: the oldest queued (post 3) is dropped
  const dropped = await withTimeout(responses[3], 5000, 'dropped request to settle');
  check('the oldest overflow request is dropped', dropped.ok && dropped.dropped === true && dropped.verdict === null);

  release[0]();
  await flushWorkerTurns();
  check('a freed slot serves the newest request first', served[3]?.post_text.startsWith('Post number 15:'), served[3]?.post_text.slice(0, 16));
  while (release.length < 15) {
    release[release.length - 1]?.();
    await flushWorkerTurns({ turns: 5 });
  }
  release.forEach((r) => r());
  const all = await withTimeout(Promise.all(responses), 5000, 'all queued requests to settle');
  check('every request that was not dropped gets a verdict', all.filter((r) => r.verdict).length === 15 && all.filter((r) => r.dropped).length === 1);

  // Oversized post_text and author_headline are clamped before hitting the API
  served.length = 0;
  release.length = 0;
  const huge = {
    urn: 'huge',
    post_text: 'x'.repeat(5000),
    author_headline: 'y'.repeat(1000),
    media: 'z'.repeat(1000),
  };
  const hugePromise = w.call({ type: 'ANALYZE_POST', post: huge }, CONTENT_SCRIPT);
  await flushWorkerTurns();
  release[0]?.();
  await withTimeout(hugePromise, 5000, 'clamped post to settle');
  check(
    'worker clamps oversized post_text, author_headline, and media',
    served[0]?.post_text.length === 2000 && served[0]?.author_headline.length === 200 && served[0]?.media.length === 400,
    `${served[0]?.post_text.length}/${served[0]?.author_headline.length}/${served[0]?.media.length}`
  );
}

console.log(failures === 0 ? '\nAll worker-state tests passed.' : `\n${failures} worker-state test(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
