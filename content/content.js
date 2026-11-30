/**
 * LARP Detector — content script.
 *
 * Watches the LinkedIn feed, extracts feed posts as they scroll into view,
 * asks the service worker for a verdict, and paints a badge on the post.
 *
 * All judgment lives in the background worker (and lib/). This file only does
 * DOM work. LinkedIn is Ember with obfuscated classes and a virtualized feed
 * (nodes are recycled for different posts), so we:
 *   - anchor identity on `componentkey` (with `data-urn` fallbacks), not classes
 *   - keep every selector in SELECTORS, with fallbacks, so fixes are one-file
 *   - key analysis on (node, current urn) so recycled nodes get re-analyzed
 *   - keep a per-page verdict map so re-scrolled posts re-badge instantly
 */

(() => {
  if (window.__larpDetectorLoaded) return;
  window.__larpDetectorLoaded = true;

  // -------------------------------------------------------------------------
  // Selectors — when LinkedIn changes its DOM, fix it here.
  // Verified against the live feed on 2026-09-19: posts are
  //   [componentkey^="update-card-focus"]  (role=listitem, no data-urn anymore)
  //   text: [data-testid="expandable-text-box"]
  // Legacy selectors are kept as fallbacks for older/AB-tested UIs.
  // -------------------------------------------------------------------------
  const SELECTORS = {
    feedRoots: ['[data-testid="mainFeed"]', '.scaffold-finite-scroll__content', 'main'],
    posts: [
      '[componentkey^="update-card-focus"]', // current LinkedIn (2026-09)
      'div[data-urn^="urn:li:activity:"]', // legacy
      'div[data-urn^="urn:li:ugcPost:"]', // legacy
      'div.feed-shared-update-v2[data-urn]', // legacy
    ],
    text: [
      '[data-testid="expandable-text-box"]', // current LinkedIn (2026-09)
      '.feed-shared-update-v2__description',
      '.update-components-text',
      '.feed-shared-inline-show-more-text',
      '.feed-shared-text',
    ],
    // Legacy DOM only — the current UI has no stable selector for the actor
    // subtitle, so headlines are parsed from the card's text lines instead.
    headline: ['.update-components-actor__description', '.feed-shared-actor__description'],
    actor: ['.update-components-actor', '.feed-shared-actor'],
  };

  const POST_SELECTOR = SELECTORS.posts.join(',');
  const SCAN_INTERVAL_MS = 3000;
  const MAX_TEXT_CHARS = 1800;

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------
  let settings = { enabled: true, showGenuine: false, sensitivity: 1.5 };

  /** urn -> { verdict, show } — lets recycled/re-scrolled posts re-badge with no round-trip */
  const verdictByUrn = new Map();
  /** textHash -> { verdict, show } — LinkedIn re-renders cards with NEW ids for the
   *  same post, so identity needs a content fallback to avoid re-analyzing. */
  const verdictByText = new Map();
  /** node -> urn last analyzed for that node (nodes get recycled) */
  const analyzedNodeUrn = new WeakMap();
  /** node -> { urn, tries } for cards seen before their text rendered */
  const textlessTries = new WeakMap();
  /** Rescans (3s apart) to wait for a card's text before giving up on it. */
  const MAX_TEXTLESS_TRIES = 5;

  let intersectionObserver = null;
  let mutationObserver = null;
  let mutationTimer = null;
  let scanTimer = null;
  let tornDown = false;
  const lifecycle = typeof AbortController === 'function' ? new AbortController() : null;
  const listenerOpts = (extra = {}) => (lifecycle ? { ...extra, signal: lifecycle.signal } : extra);

  /** Debug counters — read from the console or the browser-control test harness. */
  const debug = (window.__larpDebug = {
    scans: 0,
    observed: 0,
    visible: 0,
    analyzed: 0,
    skipped: 0,
    lastScanAt: 0,
  });

  // -------------------------------------------------------------------------
  // Extension-context safety
  // -------------------------------------------------------------------------
  /**
   * Content scripts get orphaned when the extension is reloaded/updated while
   * a tab stays open: chrome.runtime.sendMessage then throws "Extension context
   * invalidated" on every call. Detect that, stop this instance cleanly, and
   * never let it surface as an uncaught error. A page reload reconnects.
   */
  function contextValid() {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  }

  let invalidatedHandled = false;
  function handleInvalidatedContext() {
    if (invalidatedHandled) return;
    invalidatedHandled = true;
    window.__larpTeardown?.();
    window.__larpDetectorLoaded = false;
    console.debug('[LARP] extension context invalidated — stopping. Reload the tab to reconnect.');
  }

  /** sendMessage that never throws; returns false when the context is gone. */
  function safeSendMessage(message, callback) {
    if (!contextValid()) {
      handleInvalidatedContext();
      return false;
    }
    try {
      chrome.runtime.sendMessage(message, (res) => {
        try {
          callback(chrome.runtime.lastError ? null : res);
        } catch {
          callback(null);
        }
      });
      return true;
    } catch {
      handleInvalidatedContext();
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------
  init();

  async function init() {
    if (!contextValid()) {
      handleInvalidatedContext();
      return;
    }
    // Registered before the first GET_SETTINGS so a change can't slip between them.
    chrome.runtime.onMessage.addListener(onRuntimeMessage);

    settings = await getSettings();
    if (!contextValid()) {
      handleInvalidatedContext();
      return;
    }
    setupIntersectionObserver();
    setupMutationObserver();
    watchNavigation();
    scan(); // starts the periodic scan if this page has posts
  }

  /**
   * The worker pushes settings and cache changes here. Content scripts have no
   * access to chrome.storage (the API keys live there), so there is no
   * onChanged to use.
   */
  function onRuntimeMessage(msg) {
    if (msg?.type === 'SETTINGS_CHANGED' && msg.settings) applySettings(msg.settings);
    if (msg?.type === 'CACHE_CLEARED') clearPageCache();
  }

  function applySettings(next) {
    const wasEnabled = settings.enabled;
    settings = { ...settings, ...next };
    if (!settings.enabled) {
      if (wasEnabled) removeAllBadges();
    } else if (!wasEnabled) {
      scan();
    } else {
      rescanVisible(); // sensitivity / showGenuine / provider / model changed
    }
  }

  function clearPageCache() {
    verdictByUrn.clear();
    verdictByText.clear();
  }

  function getSettings() {
    const defaults = { enabled: true, showGenuine: false, sensitivity: 1.5 };
    return new Promise((resolve) => {
      const sent = safeSendMessage({ type: 'GET_SETTINGS' }, (res) => {
        resolve(res?.ok ? res.settings : defaults);
      });
      if (!sent) resolve(defaults);
    });
  }

  // -------------------------------------------------------------------------
  // Observers
  // -------------------------------------------------------------------------
  function setupIntersectionObserver() {
    intersectionObserver = new IntersectionObserver(
      (entries) => {
        if (!settings.enabled) return;
        for (const entry of entries) {
          if (entry.isIntersecting) onPostVisible(entry.target);
        }
      },
      { rootMargin: '150px 0px' }
    );
  }

  function setupMutationObserver() {
    mutationObserver = new MutationObserver((mutations) => {
      let interesting = false;
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.matches?.(POST_SELECTOR) || node.querySelector?.(POST_SELECTOR)) {
            interesting = true;
            break;
          }
        }
        if (interesting) break;
      }
      if (!interesting) return;
      clearTimeout(mutationTimer);
      mutationTimer = setTimeout(scheduleScan, 250);
    });
    mutationObserver.observe(document.body, { childList: true, subtree: true });
  }

  /**
   * SPA navigation. Patching history.pushState can't work here: the content
   * script runs in an isolated world, so LinkedIn's own calls go to the page's
   * copy and never reach a patch. The Navigation API's `navigate` event is
   * dispatched on the shared object and covers push, replace, and traversal.
   * Where it's missing, popstate catches back/forward and the mutation
   * observer catches the rest.
   */
  function watchNavigation() {
    const rescanSoon = () => {
      if (!tornDown) setTimeout(scheduleScan, 500);
    };
    if (window.navigation?.addEventListener) {
      window.navigation.addEventListener('navigate', rescanSoon, listenerOpts());
    } else {
      window.addEventListener('popstate', rescanSoon, listenerOpts());
    }
  }

  let scanScheduled = false;
  function scheduleScan() {
    if (scanScheduled || tornDown) return;
    scanScheduled = true;
    requestIdleCallback(() => {
      scanScheduled = false;
      if (!tornDown) scan();
    });
  }

  function feedRoots() {
    const unique = new Set();
    for (const sel of SELECTORS.feedRoots) {
      for (const root of document.querySelectorAll(sel)) unique.add(root);
    }
    const roots = [...unique];
    // `main` usually wraps the feed root; scanning both would visit every post twice.
    const outermost = roots.filter((r) => !roots.some((o) => o !== r && o.contains(r)));
    return outermost.length ? outermost : [document.body];
  }

  function scan() {
    if (!settings.enabled || document.hidden) {
      stopScanTimer();
      return;
    }
    debug.scans++;
    debug.lastScanAt = Date.now();
    let found = 0;
    for (const root of feedRoots()) {
      for (const el of root.querySelectorAll(POST_SELECTOR)) {
        found++;
        observePost(el);
      }
    }
    // The periodic scan only catches recycled nodes, so it idles on pages with
    // no posts (messaging, settings…). The mutation observer and navigation
    // listener call scan() again once posts appear.
    if (found) startScanTimer();
    else stopScanTimer();
  }

  function startScanTimer() {
    if (!scanTimer && !tornDown && !document.hidden) scanTimer = setInterval(scan, SCAN_INTERVAL_MS);
  }

  function stopScanTimer() {
    clearInterval(scanTimer);
    scanTimer = null;
  }

  /** Only badge the outermost activity node — reshares nest one inside another. */
  function isNestedPost(el) {
    return Boolean(el.parentElement?.closest(POST_SELECTOR));
  }

  function observePost(el) {
    if (isNestedPost(el)) return;
    if (!el.dataset.larpObserved) {
      el.dataset.larpObserved = '1';
      debug.observed++;
      intersectionObserver.observe(el);
    }
    // Already visible (e.g. after a rescan)? Analyze immediately.
    if (isInViewport(el)) onPostVisible(el);
  }

  function rescanVisible() {
    clearPageCache();
    for (const el of document.querySelectorAll(POST_SELECTOR)) {
      analyzedNodeUrn.delete(el);
      textlessTries.delete(el);
      if (isInViewport(el)) onPostVisible(el, true);
    }
  }

  function isInViewport(el) {
    const rect = el.getBoundingClientRect();
    return rect.top < window.innerHeight + 150 && rect.bottom > -150;
  }

  // -------------------------------------------------------------------------
  // Extraction
  // -------------------------------------------------------------------------
  function urnOf(el) {
    return (
      el.getAttribute('data-urn') ||
      el.closest('[data-urn]')?.getAttribute('data-urn') ||
      el.getAttribute('componentkey') || // current LinkedIn: update-card-focus<id>FeedType_...
      el.closest('[componentkey^="update-card-focus"]')?.getAttribute('componentkey') ||
      null
    );
  }

  /** FNV-1a — content identity fallback when the DOM id changes between renders. */
  function textHash(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36);
  }

  // -------------------------------------------------------------------------
  // Card-text parsers — the current UI has no stable class/testid anchors for
  // actor chrome, so we parse the card's rendered lines. Durable against
  // LinkedIn's hashed-class churn; adjust the patterns when the layout shifts.
  // -------------------------------------------------------------------------
  //
  // LinkedIn is localized. The timestamp and connection-degree patterns are
  // shape-based (a number plus a short unit; a bullet plus 1–3), so they hold
  // in any language. Words that can't be matched by shape — "Promoted",
  // "Follow" — come from per-locale lists. Those lists only match whole lines
  // near the top of the card, so an extra or wrong entry costs nothing.
  // Unlisted locales degrade to "no headline" and "not detected as promoted".
  // Generic "ad" words (Anzeige, Reklam, 広告…) are left out on purpose: the
  // headline sits within the first lines too, and could be exactly that word.
  const PROMOTED_WORDS = [
    'promoted', 'sponsored', // en
    'gesponsert', // de
    'sponsorisé', 'sponsorisée', 'promu', 'promue', // fr
    'promocionado', 'promocionada', 'patrocinado', 'patrocinada', // es, pt
    'promovido', 'promovida', // pt
    'sponsorizzato', 'sponsorizzata', // it
    'gepromoot', 'gesponsord', // nl
    'promowane', 'sponsorowane', // pl
    'sponsrad', 'sponset', 'sponsoreret', // sv, no, da
    'sponsorlu', // tr
    'disponsori', 'dipromosikan', // id
    'プロモーション', // ja
    '推广', '推廣', '赞助', '贊助', // zh
    '프로모션', // ko
  ];
  const FOLLOW_WORDS = [
    'follow', 'following', 'connect', // en
    'folgen', 'vernetzen', // de
    'suivre', 'se connecter', // fr
    'seguir', 'siguiendo', 'seguindo', 'conectar', // es, pt
    'segui', 'collegati', // it
    'volgen', 'connectie maken', // nl
    'obserwuj', // pl
    'följ', 'følg', // sv, no/da
    'takip et', // tr
    'ikuti', // id
    'フォロー', 'フォロー中', // ja
    '关注', '關注', '已关注', // zh
    '팔로우', '팔로잉', // ko
  ];
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wordAlternation = (words) => words.map(escapeRe).join('|');
  const RE_PROMOTED_LINE = new RegExp(`^(${wordAlternation(PROMOTED_WORDS)})$`, 'iu');
  /** "Promoted" inside a longer actor line; CJK has no word boundaries, so delimit by space/start/end. */
  const RE_PROMOTED_WORD = new RegExp(`(^|[\\s•·|])(${wordAlternation(PROMOTED_WORDS)})($|[\\s•·|])`, 'iu');
  const RE_CHROME_LINE = new RegExp(`^(feed post|suggested|${wordAlternation(PROMOTED_WORDS)})$`, 'iu');
  // "2d", "1mo", "3 Std.", "1 mois", "3天", "21h • Edited", "21 h • Modifié".
  // Shape alone also fits a body line like "5 tips"; the parser never skips
  // past the first body line, so that can't eat the headline slot.
  const RE_TIME_LINE = /^\d{1,3}\s?\p{L}{1,4}\.?(\s*[•·]\s*\p{L}[\p{L}\p{M} ]{0,20})?$/u;
  // "• 3rd+", "• 2nd", "• 3.+", "• 3e et +", "• 2º", "• 3er+", "• 2촌"
  const RE_DEGREE_LINE = /^[•·]\s*[1-3](?!\d)\S{0,4}(\s+\S{1,3}){0,2}$/u;
  const RE_FOLLOW_LINE = new RegExp(`^[•·]?\\s*(${wordAlternation(FOLLOW_WORDS)}|\\+)$`, 'iu');
  const RE_SOCIAL_LINE = /(likes|liked|reposted|commented on|celebrates) this|and \d+ others/i;
  // Our own badge renders inside the card and pollutes innerText — filter it.
  // The pill is inline-flex, so it appears as ONE line ("LARP | 33%") or
  // split across flex items ("LARP", "|", "33%"). Legacy role labels are kept
  // so stale-build badges in test pages don't leak.
  const RE_BADGE_LABEL = /^(checking for larp…|\||real( one)?|larp|sponsored|philosopher|10x engineer|influencer|martyr|bait|ai slop)(\s*[|·]?\s*~?\d{1,3}%)?$/i;
  const RE_PERCENT = /^~?\d{1,3}%$/;

  function cardLines(el) {
    return el.innerText
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !RE_BADGE_LABEL.test(l) && !RE_PERCENT.test(l));
  }

  /**
   * Headline = the line between "<name> [• 3rd+]" and the timestamp, e.g.
   *   Feed post / Suggested / Fathan Kartagama / • 3rd+ / <HEADLINE> / 2d / Follow
   * The connection-degree line is the anchor when present: it is shape-matched,
   * so it holds in every locale, while the chrome and social-proof lines above
   * the name are English-only patterns. Company pages have no degree line and
   * no headline — then the next line is the post body, which we must not
   * mistake for one.
   */
  function extractHeadlineFromLines(lines, postText) {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const firstBodyLine = norm(postText.split('\n')[0]);
    const isBody = (line) => {
      const c = norm(line);
      return Boolean(firstBodyLine && c && (c.startsWith(firstBodyLine.slice(0, 30)) || firstBodyLine.startsWith(c)));
    };

    let i = 0;
    const degree = lines.slice(0, 8).findIndex((l) => RE_DEGREE_LINE.test(l));
    if (degree !== -1) {
      i = degree;
    } else {
      while (i < lines.length && (RE_CHROME_LINE.test(lines[i]) || RE_SOCIAL_LINE.test(lines[i]))) i++;
      i++; // skip the author name
    }
    while (i < lines.length && (RE_DEGREE_LINE.test(lines[i]) || RE_CHROME_LINE.test(lines[i]))) i++;
    while (i < lines.length && !isBody(lines[i]) && (RE_TIME_LINE.test(lines[i]) || RE_FOLLOW_LINE.test(lines[i]))) i++;
    const candidate = lines[i] || '';
    if (!candidate || RE_TIME_LINE.test(candidate) || RE_FOLLOW_LINE.test(candidate)) return '';

    // Company posts: the "headline" slot holds the post body — reject that.
    if (isBody(candidate)) return '';
    return candidate.slice(0, 200);
  }

  function isPromotedCard(el, lines) {
    if (lines.slice(0, 4).some((l) => RE_PROMOTED_LINE.test(l))) return true;
    for (const sel of SELECTORS.actor) {
      const actors = el.querySelectorAll ? [...el.querySelectorAll(sel)] : [el.querySelector(sel)].filter(Boolean);
      for (const actor of actors) {
        if (typeof POST_SELECTOR === 'string') {
          const owner = actor.closest?.(POST_SELECTOR);
          if (owner && owner !== el) continue;
        }
        const actorText = actor.innerText?.slice(0, 200) || '';
        if (RE_PROMOTED_WORD.test(actorText)) return true;
      }
    }
    return false;
  }

  function extractPost(el) {
    const urn = urnOf(el);
    if (!urn) return null;

    let post_text = '';
    for (const sel of SELECTORS.text) {
      const node = firstOwnNode(el, sel);
      const text = node ? stripTrailingControls(node, node.innerText?.trim() || '') : '';
      if (text.length > post_text.length) post_text = text;
    }
    post_text = post_text
      .replace(/\s*…?\s*see more\s*$/i, '')
      .trim()
      .slice(0, MAX_TEXT_CHARS);

    let author_headline = '';
    for (const sel of SELECTORS.headline) {
      const text = firstOwnNode(el, sel)?.innerText?.trim() || '';
      if (text) {
        author_headline = text.slice(0, 200);
        break;
      }
    }

    const lines = cardLines(el);
    if (!author_headline) author_headline = extractHeadlineFromLines(lines, post_text);

    return { urn, post_text, author_headline, media: extractMedia(el), isPromoted: isPromotedCard(el, lines) };
  }

  /** True when `node` belongs to `el` itself and not to a nested reshared card. */
  function isOwnNode(el, node) {
    const owner = node.closest?.(POST_SELECTOR);
    return !owner || owner === el;
  }

  function ownNodes(el, sel) {
    return [...el.querySelectorAll(sel)].filter((n) => isOwnNode(el, n));
  }

  function firstOwnNode(el, sel) {
    return ownNodes(el, sel)[0] ?? null;
  }

  /**
   * Drop the "…see more" expander from the end of the post text. It's a
   * button inside the text box, so its own label is what to strip — in any
   * locale. The English regex in extractPost stays as a fallback.
   */
  function stripTrailingControls(node, text) {
    for (const control of node.querySelectorAll?.('button, [role="button"]') || []) {
      const label = control.innerText?.trim();
      if (label && text.endsWith(label)) text = text.slice(0, -label.length).replace(/\s*…?\s*$/, '');
    }
    return text;
  }

  /**
   * What the post carries besides its text, as one short line for the judge:
   * media kinds, author-written alt text, and link previews. LinkedIn's
   * default alt is empty or "View image", so image CONTENT is not available —
   * only that an image is there.
   */
  const RE_GENERIC_ALT = /^(view\b|image\b|photo\b|no alternative text)|profile|logo/i;
  function extractMedia(el) {
    const kinds = [];
    if (firstOwnNode(el, 'video')) kinds.push('video');
    const bigImages = ownNodes(el, 'img').filter((im) => im.width >= 200 && !/profile/i.test(im.alt || ''));
    // A video's poster frame is an <img> too — don't report it as a photo.
    if (bigImages.length && !kinds.includes('video')) kinds.push(bigImages.length > 1 ? `${bigImages.length} images` : 'image');
    if (firstOwnNode(el, 'iframe[title*="document" i], [aria-label*="document" i], [aria-label*="carousel" i]')) kinds.push('document');

    const alts = [...new Set(bigImages.map((im) => (im.alt || '').trim()).filter((a) => a.length > 12 && !RE_GENERIC_ALT.test(a)))];

    const links = [];
    const seen = new Set();
    for (const a of ownNodes(el, 'a[href]')) {
      let url;
      try { url = new URL(a.href); } catch { continue; }
      if (/(^|\.)linkedin\.com$/.test(url.hostname)) continue;
      const domain = url.hostname.replace(/^www\./, '');
      if (seen.has(domain)) continue;
      seen.add(domain);
      const title = a.innerText.trim().replace(/\s+/g, ' ').slice(0, 120);
      links.push(title ? `${domain} — "${title}"` : domain);
      if (links.length >= 2) break;
    }

    const parts = [];
    if (kinds.length) parts.push(`Attached: ${kinds.join(', ')}`);
    if (alts.length) parts.push(`Alt text: ${alts.slice(0, 2).map((a) => `"${a.slice(0, 120)}"`).join('; ')}`);
    if (links.length) parts.push(`Link: ${links.join('; ')}`);
    return parts.join('. ').slice(0, 400);
  }

  // -------------------------------------------------------------------------
  // Analysis flow
  // -------------------------------------------------------------------------
  function onPostVisible(el, force = false) {
    if (isNestedPost(el)) return;
    const urn = urnOf(el);
    if (!urn) return;
    debug.visible++;

    // Node recycled to a different post? Drop stale badges first.
    purgeStaleBadges(el, urn);

    const lastUrn = analyzedNodeUrn.get(el);
    if (!force && lastUrn === urn) {
      // LinkedIn re-renders card contents in place and can drop our pill with
      // them; the id stays the same, so restore it from the page map.
      const known = verdictByUrn.get(urn);
      if (known?.show && !hasVerdictBadge(el, urn)) applyVerdict(el, urn, known.verdict, known.show);
      else placeBadges(el);
      return;
    }

    // Instant re-badge from the per-page map.
    const known = verdictByUrn.get(urn);
    if (known && !force) {
      applyVerdict(el, urn, known.verdict, known.show);
      return;
    }

    const post = extractPost(el);
    if (!post) return;

    if (post.isPromoted) {
      // The worker owns the sponsored verdict too; no "checking" pill, since
      // there is nothing to analyze.
      analyzedNodeUrn.set(el, urn);
      requestVerdict(el, urn, post, null);
      return;
    }
    if (!post.post_text || post.post_text.trim().length < 20) {
      // LinkedIn renders the card shell before the post text. Leave the card
      // unmarked so the periodic scan retries it, but stop after a few tries
      // for posts that really have no text (image-only, polls).
      const prev = textlessTries.get(el);
      const tries = prev?.urn === urn ? prev.tries + 1 : 1;
      textlessTries.set(el, { urn, tries });
      if (tries >= MAX_TEXTLESS_TRIES) analyzedNodeUrn.set(el, urn);
      debug.skipped++;
      return;
    }

    analyzedNodeUrn.set(el, urn);
    textlessTries.delete(el);

    // Same post rendered as a fresh card (new componentkey)? Re-badge from the
    // text cache without another analysis round-trip. Hash a normalized prefix:
    // LinkedIn re-renders long posts with different collapse/truncation states,
    // and the prefix is what stays stable across those renders.
    const textKey = textHash(post.post_text.slice(0, 160).toLowerCase());
    const knownByText = verdictByText.get(textKey);
    if (knownByText && !force) {
      applyVerdict(el, urn, knownByText.verdict, knownByText.show);
      return;
    }

    debug.analyzed++;
    showAnalyzing(el, urn);
    requestVerdict(el, urn, post, textKey);
  }

  /**
   * Ask the worker, which falls back to heuristics itself when the provider
   * fails. When the worker can't answer at all, or dropped the request from
   * its queue because the post was long scrolled past, the card is left
   * unmarked so the next scan asks again if it's still on screen.
   */
  function requestVerdict(el, urn, post, textKey) {
    const forget = () => {
      if (analyzedNodeUrn.get(el) === urn) analyzedNodeUrn.delete(el);
    };
    const sent = safeSendMessage({ type: 'ANALYZE_POST', post }, (res) => {
      removeBadge(el, urn, 'analyzing');
      if (!res?.ok || res.dropped) {
        forget();
        return;
      }
      if (urnOf(el) !== urn) {
        // Node was recycled while the answer was in flight — stash it so the
        // post re-badges instantly when it scrolls back into view.
        if (res.verdict) {
          verdictByUrn.set(urn, { verdict: res.verdict, show: res.show });
          if (textKey) verdictByText.set(textKey, { verdict: res.verdict, show: res.show });
        }
        return;
      }
      applyVerdict(el, urn, res.verdict, res.show, { store: true, textKey });
    });
    if (!sent) {
      removeBadge(el, urn, 'analyzing');
      forget();
    }
  }

  // -------------------------------------------------------------------------
  // Badge rendering
  // -------------------------------------------------------------------------
  function badgesOf(el) {
    return el.querySelectorAll('.larp-badge');
  }

  function disposeBadge(badge) {
    if (badge === hoverBadge) hideHoverCard();
    badge.remove();
  }

  function purgeStaleBadges(el, urn) {
    for (const badge of badgesOf(el)) {
      if (badge.dataset.urn !== urn) disposeBadge(badge);
    }
  }

  function removeBadge(el, urn, kind) {
    for (const badge of badgesOf(el)) {
      if (badge.dataset.urn === urn && (!kind || badge.dataset.kind === kind)) disposeBadge(badge);
    }
  }

  function hasVerdictBadge(el, urn) {
    return [...badgesOf(el)].some((b) => b.dataset.urn === urn && b.dataset.kind === 'verdict' && !b.classList.contains('larp-stamp'));
  }

  /**
   * Place the badge at the top-right of the post card — over the header strip,
   * which always has the card's own background (never an image), so the pill
   * stays legible on media-heavy posts.
   */
  function insertBadge(el, badge) {
    el.classList.add('larp-post-anchor');
    badge.dataset.anchor = 'top-right';
    el.appendChild(badge);
    placeBadges(el);
  }

  // The pill's row inside the card (content.css: top 8px, height 20px), and
  // the fallback offset that clears the dismiss "x" and "…" menu alone.
  const PILL_ROW = { top: 8, bottom: 28 };
  const PILL_GAP = 8;
  const PILL_MIN_RIGHT = 96;
  const HEADER_CONTROLS = 'button, a[href], [role="button"]';

  /**
   * How far from the card's right edge the pill must sit to clear LinkedIn's
   * own controls on its row. Which controls share that row varies: Follow
   * sits beside "…" and the dismiss "x" on some cards and on a second row on
   * others, so it's measured per card instead of hard-coded.
   */
  /**
   * Match LinkedIn's actual surface theme (not just OS prefers-color-scheme,
   * since users commonly run dark macOS with light LinkedIn).
   */
  function pageTheme() {
    const html = document.documentElement;
    if (html?.classList?.contains('theme--dark') || html?.dataset?.theme === 'dark') return 'dark';
    if (html?.classList?.contains('theme--light') || html?.dataset?.theme === 'light') return 'light';
    try {
      const bg = window.getComputedStyle?.(document.body)?.backgroundColor;
      const m = bg?.match(/^rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)$/);
      if (m && (m[4] === undefined || Number(m[4]) > 0.2)) {
        const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
        return lum < 128 ? 'dark' : 'light';
      }
    } catch {
      // ignore in minimal test DOMs
    }
    return window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'light';
  }

  function pillRightOffset(el) {
    const card = el.getBoundingClientRect();
    if (!card.width) return { right: PILL_MIN_RIGHT, compactStamp: false };
    const rowTop = card.top + PILL_ROW.top;
    const rowBottom = card.top + PILL_ROW.bottom;
    let right = PILL_MIN_RIGHT;
    for (const control of el.querySelectorAll(HEADER_CONTROLS)) {
      if (control.closest('.larp-badge') || control.closest('[data-testid="expandable-text-box"]')) continue;
      const r = control.getBoundingClientRect();
      if (!r.width || !r.height) continue; // hidden
      if (r.bottom <= rowTop || r.top >= rowBottom) continue; // not on the pill's row
      if (r.left < card.left + card.width / 2) continue; // the author side of the header
      right = Math.max(right, Math.ceil(card.right - r.left) + PILL_GAP);
    }
    // Hide the settled stamp if placing it 124px left of the pill would crowd the author name.
    const compactStamp = card.width - (right + 124) < 260;
    return { right, compactStamp };
  }

  /** Re-measured on every rescan: Follow renders late and changes width once clicked. */
  function placeBadges(el) {
    const badges = [...badgesOf(el)];
    if (!badges.length) return;
    const { right: px, compactStamp } = pillRightOffset(el);
    const right = `${px}px`;
    const theme = pageTheme();
    for (const badge of badges) {
      if (badge.style.getPropertyValue?.('--larp-pill-right') !== right) {
        badge.style.setProperty?.('--larp-pill-right', right);
      }
      if (badge.dataset.theme !== theme) badge.dataset.theme = theme;
      if (badge.classList.contains('larp-stamp')) {
        if (compactStamp) badge.dataset.compact = '1';
        else delete badge.dataset.compact;
      }
    }
  }

  function showAnalyzing(el, urn) {
    removeBadge(el, urn, 'analyzing');
    if (badgesOf(el).length > 0) return; // a verdict badge already sits there
    const badge = document.createElement('div');
    badge.className = 'larp-badge larp-badge--analyzing';
    badge.dataset.urn = urn;
    badge.dataset.kind = 'analyzing';
    badge.dataset.theme = pageTheme();
    badge.textContent = 'checking for larp…';
    insertBadge(el, badge);
  }

  function verdictSignature(verdict) {
    return `${verdict.label || 'LARP'}|${verdict.pct ?? ''}|${verdict.estimated ? '1' : '0'}|${verdict.score ?? ''}|${verdict.source || ''}`;
  }

  function applyVerdict(el, urn, verdict, show, opts = {}) {
    removeBadge(el, urn, 'analyzing');

    if (opts.store) {
      verdictByUrn.set(urn, { verdict, show: Boolean(verdict && show) });
      if (opts.textKey && verdict) verdictByText.set(opts.textKey, { verdict, show: Boolean(show) });
    }

    if (!verdict || !show) {
      removeBadge(el, urn, 'verdict');
      return;
    }

    const sig = verdictSignature(verdict);
    // Idempotence: the 3s scan re-visits visible posts. Match only the pill
    // (never the stamp alone, which would hide a dropped pill) and compare the
    // full verdict signature so switching providers refreshes stale hover data.
    const existing = [...badgesOf(el)].find(
      (b) => b.dataset.urn === urn && b.dataset.kind === 'verdict' && !b.classList.contains('larp-stamp')
    );
    if (existing && existing.dataset.sig === sig) {
      placeBadges(el);
      return;
    }

    const tone = verdict.kind === 'genuine' ? 'real' : verdict.kind === 'sponsored' ? 'sponsored' : 'larp';
    // Preserve an existing LARP stamp when replacing only the pill (e.g. pill
    // dropped by re-render or provider switched), avoiding an unwanted re-slam.
    const keptStamp =
      tone === 'larp'
        ? [...badgesOf(el)].find((b) => b.dataset.urn === urn && b.classList.contains('larp-stamp'))
        : null;
    for (const b of badgesOf(el)) {
      if (b !== keptStamp && b.dataset.urn === urn && b.dataset.kind === 'verdict') disposeBadge(b);
    }

    const badge = document.createElement('div');
    badge.className = `larp-badge larp-badge--${tone}`;
    badge.dataset.urn = urn;
    badge.dataset.kind = 'verdict';
    badge.dataset.label = verdict.label || 'LARP';
    badge.dataset.pct = String(verdict.pct ?? '');
    badge.dataset.sig = sig;
    badge.dataset.theme = pageTheme();
    badge.tabIndex = 0;
    badge.setAttribute('role', 'button');
    badge.setAttribute('aria-label', `${verdict.label}${typeof verdict.pct === 'number' ? `, ${verdict.pct}%` : ''}. Show details`);
    badge.setAttribute('aria-expanded', 'false');
    badge.setAttribute('aria-controls', HOVER_CARD_ID);

    const dot = document.createElement('span');
    dot.className = 'larp-badge__dot';

    const label = document.createElement('span');
    label.className = 'larp-badge__label';
    label.textContent = verdict.label || 'LARP';

    badge.append(dot, label);

    if (typeof verdict.pct === 'number') {
      const sep = document.createElement('span');
      sep.className = 'larp-badge__sep';
      sep.textContent = '|';
      const pct = document.createElement('span');
      pct.className = 'larp-badge__pct';
      // Estimated pcts (no probability distribution) get a ~ prefix so the
      // badge itself shows the confidence is a guess, not a Jev probability.
      pct.textContent = `${verdict.estimated ? '~' : ''}${verdict.pct}%`;
      badge.append(sep, pct);
    }

    attachHoverCard(badge, verdict, tone);
    if (tone === 'larp' && !keptStamp) el.appendChild(stampFor(badge));
    insertBadge(el, badge);
  }

  /**
   * The rubber stamp slammed over a LARP post. Same urn/kind/label as the pill
   * so removeBadge and the idempotence check treat them as one verdict. Its
   * word is CSS `content`, never a text node — innerText (and so the post
   * hash) can't see it.
   */
  function stampFor(badge) {
    const stamp = document.createElement('div');
    stamp.className = 'larp-badge larp-stamp';
    stamp.setAttribute('aria-hidden', 'true');
    Object.assign(stamp.dataset, {
      urn: badge.dataset.urn,
      kind: 'verdict',
      label: badge.dataset.label,
      pct: badge.dataset.pct,
      stamp: 'LARP',
    });
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      stamp.classList.add('is-settled');
    } else {
      stamp.addEventListener('animationend', (e) => {
        if (e.animationName === 'larp-stamp-settle') stamp.classList.add('is-settled');
      });
    }
    return stamp;
  }

  // --- Hover card -------------------------------------------------------------
  // Lives in document.body, NOT inside the post card: anything rendered in the
  // card ends up in innerText and would change the post hash.
  //
  // Hover or focus previews it; click, Enter, or Space pins it open, which is
  // the only way in for touch. A pinned card closes on a second press, Escape,
  // a press elsewhere, blur, or scroll. Only one card exists at a time, so
  // one id serves every pill's aria-describedby / aria-controls.
  const HOVER_CARD_ID = 'larp-detector-card';
  let hoverCard = null;
  let hoverBadge = null;
  let hoverPinned = false;

  function hideHoverCard() {
    hoverCard?.remove();
    hoverCard = null;
    if (hoverBadge) {
      hoverBadge.removeAttribute?.('aria-describedby');
      hoverBadge.setAttribute('aria-expanded', 'false');
    }
    hoverBadge = null;
    hoverPinned = false;
  }

  function showHoverCard(badge, verdict, tone, { pinned = false } = {}) {
    hideHoverCard();
    const card = document.createElement('div');
    card.id = HOVER_CARD_ID;
    card.className = `larp-card larp-card--${tone}${pinned ? ' is-pinned' : ''}`;
    card.dataset.theme = pageTheme();
    card.setAttribute('role', 'tooltip');

    const head = document.createElement('div');
    head.className = 'larp-card__head';
    const title = document.createElement('span');
    title.className = 'larp-card__title';
    title.textContent = verdict.label;
    head.append(title);
    if (typeof verdict.pct === 'number') {
      const pct = document.createElement('span');
      pct.className = 'larp-card__pct';
      pct.textContent = `${verdict.estimated ? '~' : ''}${verdict.pct}% confidence`;
      head.append(pct);
    }
    card.append(head);

    if (tone !== 'sponsored' && typeof verdict.score === 'number') {
      const bar = document.createElement('div');
      bar.className = 'larp-card__bar';
      const fill = document.createElement('span');
      fill.style.width = `${Math.round((Math.min(4, Math.max(0, verdict.score)) / 4) * 100)}%`;
      bar.append(fill);
      const cap = document.createElement('div');
      cap.className = 'larp-card__caption';
      cap.textContent = `LARP intensity ${verdict.score.toFixed(1)} / 4`;
      card.append(bar, cap);
    }

    const list = document.createElement('ul');
    list.className = 'larp-card__list';
    for (const line of verdict.details || []) {
      if (/^LARP intensity:/.test(line)) continue; // already shown as the bar
      const li = document.createElement('li');
      if (/^Source:|^Estimated confidence/.test(line)) li.className = 'is-meta';
      li.textContent = line;
      list.append(li);
    }
    card.append(list);

    document.body.append(card);
    const r = badge.getBoundingClientRect();
    const w = card.offsetWidth;
    const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w));
    const below = r.bottom + 6 + card.offsetHeight < window.innerHeight;
    const rawTop = below ? r.bottom + 6 : r.top - card.offsetHeight - 6;
    const top = Math.max(8, Math.min(window.innerHeight - card.offsetHeight - 8, rawTop));
    card.style.left = `${left}px`;
    card.style.top = `${top}px`;
    hoverCard = card;
    hoverBadge = badge;
    hoverPinned = pinned;
    badge.setAttribute('aria-describedby', HOVER_CARD_ID);
    badge.setAttribute('aria-expanded', String(pinned));
  }

  function attachHoverCard(badge, verdict, tone) {
    const preview = () => {
      if (hoverBadge !== badge) showHoverCard(badge, verdict, tone);
    };
    const toggle = (e) => {
      // The pill sits inside LinkedIn's card, which opens the post on click.
      e.preventDefault();
      e.stopPropagation();
      if (hoverBadge === badge && hoverPinned) hideHoverCard();
      else showHoverCard(badge, verdict, tone, { pinned: true });
    };
    badge.addEventListener('mouseenter', preview);
    badge.addEventListener('focus', preview);
    badge.addEventListener('mouseleave', () => {
      if (hoverBadge === badge && !hoverPinned) hideHoverCard();
    });
    badge.addEventListener('blur', () => {
      if (hoverBadge === badge) hideHoverCard();
    });
    badge.addEventListener('click', toggle);
    badge.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') toggle(e);
      else if (e.key === 'Escape' && hoverBadge === badge) hideHoverCard();
    });
  }

  window.addEventListener('scroll', hideHoverCard, listenerOpts({ passive: true, capture: true }));
  // A press anywhere outside the pill and pinned card closes it.
  document.addEventListener?.(
    'pointerdown',
    (e) => {
      if (tornDown) return;
      if (hoverPinned && !hoverBadge?.contains(e.target) && !hoverCard?.contains(e.target)) hideHoverCard();
    },
    listenerOpts({ capture: true })
  );
  document.addEventListener?.(
    'keydown',
    (e) => {
      if (!tornDown && e.key === 'Escape' && hoverCard) hideHoverCard();
    },
    listenerOpts({ capture: true })
  );
  document.addEventListener?.(
    'visibilitychange',
    () => {
      if (tornDown) return;
      if (document.hidden) {
        stopScanTimer();
        hideHoverCard();
      } else {
        scheduleScan();
      }
    },
    listenerOpts()
  );

  function removeAllBadges() {
    hideHoverCard();
    for (const badge of document.querySelectorAll('.larp-badge')) disposeBadge(badge);
    clearPageCache();
    for (const el of document.querySelectorAll(POST_SELECTOR)) {
      intersectionObserver?.unobserve?.(el);
      analyzedNodeUrn.delete(el);
      textlessTries.delete(el);
      el.classList?.remove?.('larp-post-anchor');
      delete el.dataset.larpObserved;
    }
  }

  // -------------------------------------------------------------------------
  // Cleanup / bfcache
  // -------------------------------------------------------------------------
  /** Lets a test harness (or a session teardown) stop this instance cleanly. */
  window.__larpTeardown = () => {
    tornDown = true;
    lifecycle?.abort();
    stopScanTimer();
    clearTimeout(mutationTimer);
    mutationTimer = null;
    hideHoverCard();
    intersectionObserver?.disconnect();
    mutationObserver?.disconnect();
    try {
      chrome.runtime.onMessage.removeListener(onRuntimeMessage);
    } catch {
      // context already gone
    }
  };

  window.addEventListener('pagehide', stopScanTimer, listenerOpts());
  window.addEventListener(
    'pageshow',
    () => {
      if (!tornDown) scheduleScan(); // restarts the periodic scan if there are posts
    },
    listenerOpts()
  );
})();
