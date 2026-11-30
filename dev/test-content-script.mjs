/**
 * Regression tests for the content script's DOM handling, against a minimal
 * mocked DOM and chrome.runtime:
 *
 *   node dev/test-content-script.mjs
 *
 *  - only the outermost card of a reshare is analyzed
 *  - CACHE_CLEARED forgets page verdicts without re-analyzing or re-slamming
 *  - SETTINGS_CHANGED rescans visible posts; off-screen posts re-evaluate on scroll
 *  - under prefers-reduced-motion the LARP stamp starts settled
 *  - the pill clears LinkedIn controls on its row, measured per card
 *  - pills dropped by a LinkedIn re-render come back; textless cards are retried
 *  - SPA navigation is caught through the Navigation API, not a history patch
 *  - promoted cards get the worker's SPONSORED verdict; dropped/failed requests retry
 *  - the pill opens its details card by click and keyboard, linked by aria-describedby
 */

const EXT_URL = 'chrome-extension://test/';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, condition, extra = '') {
  if (!condition) failures++;
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${extra ? `  — ${extra}` : ''}`);
}

function makeEl(tag = 'div', attrs = {}) {
  const children = [];
  const classes = new Set();
  const listeners = {};
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    dataset: {},
    style: {
      _props: {},
      setProperty(k, v) {
        this._props[k] = v;
      },
      getPropertyValue(k) {
        return this._props[k] ?? '';
      },
    },
    parentElement: null,
    innerText: '',
    textContent: '',
    tabIndex: -1,
    offsetWidth: 200,
    offsetHeight: 80,
    _top: 100,
    _bottom: 300,
    get className() {
      return [...classes].join(' ');
    },
    set className(v) {
      classes.clear();
      for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c);
    },
    classList: {
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    getAttribute: (k) => attrs[k] ?? null,
    setAttribute: (k, v) => {
      attrs[k] = String(v);
    },
    removeAttribute: (k) => {
      delete attrs[k];
    },
    addEventListener: (ev, fn) => {
      (listeners[ev] ??= []).push(fn);
    },
    /** Test helper: fire this element's listeners for `ev`. */
    dispatch: (ev, props = {}) => {
      const event = { type: ev, defaultPrevented: false, propagationStopped: false, ...props };
      event.preventDefault = () => (event.defaultPrevented = true);
      event.stopPropagation = () => (event.propagationStopped = true);
      for (const fn of listeners[ev] || []) fn(event);
      return event;
    },
    getBoundingClientRect: () => ({ top: el._top, bottom: el._bottom, right: 400 }),
    appendChild: (child) => {
      child.parentElement = el;
      children.push(child);
      return child;
    },
    append: (...nodes) => nodes.forEach((n) => el.appendChild(n)),
    remove: () => {
      if (!el.parentElement) return;
      const idx = el.parentElement._children.indexOf(el);
      if (idx !== -1) el.parentElement._children.splice(idx, 1);
      el.parentElement = null;
    },
    matches: (sel) => {
      if (sel.includes('update-card-focus')) {
        return String(attrs.componentkey || '').startsWith('update-card-focus');
      }
      return false;
    },
    contains: (other) => {
    for (let cur = other; cur; cur = cur.parentElement) if (cur === el) return true;
    return false;
  },
  closest: (sel) => {
      let cur = el;
      while (cur) {
        if (cur.matches?.(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector: (sel) => el.querySelectorAll(sel)[0] ?? null,
    querySelectorAll: (sel) => {
      const out = [];
      const visit = (node) => {
        for (const ch of node._children) {
          if (
            (sel === '.larp-badge' && ch.classList.contains('larp-badge')) ||
            (sel.includes('update-card-focus') && ch.matches(sel)) ||
            (sel === '[data-testid="expandable-text-box"]' && ch.getAttribute('data-testid') === 'expandable-text-box') ||
            (sel.startsWith('button,') && ch.tagName === 'BUTTON')
          ) {
            out.push(ch);
          }
          visit(ch);
        }
      };
      visit(el);
      return out;
    },
    _children: children,
  };
  return el;
}

function makePostCard(urn, text, { top = 100, bottom = 300 } = {}) {
  const card = makeEl('div', { componentkey: urn });
  card._top = top;
  card._bottom = bottom;
  card.innerText = `Feed post\nJane Doe\n• 2nd\nFounder | Visionary\n2d\nFollow\n${text}`;
  const box = makeEl('div', { 'data-testid': 'expandable-text-box' });
  box.innerText = text;
  card.appendChild(box);
  return card;
}

// <main> wraps the feed root, as on the live site: both match SELECTORS.feedRoots.
const main = makeEl('main');
const root = makeEl('div');
main.appendChild(root);
const FEED_ROOTS = { '[data-testid="mainFeed"]': [root], main: [main] };
const outerReshare = makePostCard('update-card-focus-outer', 'Outer reshare commentary that is definitely over twenty chars.');
const innerReshare = makePostCard('update-card-focus-inner', 'Inner reshared post text that is also over twenty characters long.');
outerReshare.appendChild(innerReshare);

const offscreenPost = makePostCard('update-card-focus-offscreen', 'Offscreen post text that is definitely over twenty characters long.', {
  top: 2000,
  bottom: 2200,
});

root.append(outerReshare, offscreenPost);

let runtimeListener = null;
let ioCallback = null;
let reducedMotion = true;
const analyzedUrns = [];
let currentShow = true;
/** Overrides the worker's ANALYZE_POST answer when set. */
let respond = null;

globalThis.Node = { ELEMENT_NODE: 1 };
const windowListeners = {};
const navigationListeners = {};
globalThis.window = {
  innerHeight: 800,
  innerWidth: 1200,
  addEventListener: (ev, fn) => (windowListeners[ev] = fn),
  matchMedia: () => ({ matches: reducedMotion }),
  navigation: { addEventListener: (ev, fn) => (navigationListeners[ev] = fn) },
};
const documentListeners = {};
globalThis.document = {
  body: main,
  documentElement: makeEl('html'),
  hidden: false,
  createElement: (tag) => makeEl(tag),
  querySelectorAll: (sel) => FEED_ROOTS[sel] ?? main.querySelectorAll(sel),
  addEventListener: (ev, fn) => (documentListeners[ev] = fn),
};
globalThis.requestIdleCallback = (fn) => fn();
globalThis.IntersectionObserver = class {
  constructor(cb) {
    ioCallback = cb;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
};
let mutationCallback = null;
globalThis.MutationObserver = class {
  constructor(cb) {
    mutationCallback = cb;
  }
  observe() {}
  disconnect() {}
};
// Track the content script's periodic scan.
const activeIntervals = new Set();
let intervalFn = null;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
globalThis.setInterval = (fn, ms) => {
  const id = realSetInterval(fn, ms);
  activeIntervals.add(id);
  intervalFn = fn;
  return id;
};
globalThis.clearInterval = (id) => {
  activeIntervals.delete(id);
  realClearInterval(id);
};

globalThis.chrome = {
  runtime: {
    id: 'test-ext',
    lastError: null,
    getURL: (p) => `${EXT_URL}${p}`,
    onMessage: {
      addListener: (fn) => (runtimeListener = fn),
      removeListener: () => {},
    },
    sendMessage: (msg, cb) => {
      if (msg.type === 'GET_SETTINGS') {
        cb({ ok: true, settings: { enabled: true, showGenuine: false, sensitivity: 1.5 } });
      } else if (msg.type === 'ANALYZE_POST') {
        analyzedUrns.push(msg.post.urn);
        if (respond) return cb(respond(msg.post));
        cb({
          ok: true,
          verdict: { kind: 'larp', label: 'LARP', pct: 80, score: 3.2, details: [] },
          show: currentShow,
        });
      }
    },
  },
};

await import('../content/content.js');
await delay(20);

check('reshare: only outer post is analyzed on initial scan', analyzedUrns.length === 1 && analyzedUrns[0] === 'update-card-focus-outer', analyzedUrns.join(','));
const stamps = outerReshare.querySelectorAll('.larp-badge').filter((b) => b.classList.contains('larp-stamp'));
check('reduced-motion stamp starts settled immediately', stamps.length === 1 && stamps[0].classList.contains('is-settled'));
check('periodic scan runs while the page has posts', activeIntervals.size === 1);

// Nested feed roots (<main> around the feed) must not visit each post twice per scan
const visibleBefore = window.__larpDebug.visible;
intervalFn();
check('a scan visits each visible post once despite nested feed roots', window.__larpDebug.visible - visibleBefore === 1, `visits=${window.__larpDebug.visible - visibleBefore}`);

const initialStamp = stamps[0];
analyzedUrns.length = 0;

// CACHE_CLEARED: must NOT re-analyze visible posts or replace their settled stamp
runtimeListener({ type: 'CACHE_CLEARED' });
check('CACHE_CLEARED triggers zero immediate ANALYZE_POST calls', analyzedUrns.length === 0);
const stampAfterClear = outerReshare.querySelectorAll('.larp-badge').find((b) => b.classList.contains('larp-stamp'));
check('CACHE_CLEARED keeps existing stamp on screen without re-slamming', stampAfterClear === initialStamp);

// A re-rendered card with the same text (new componentkey) must re-query after CACHE_CLEARED
const rerendered = makePostCard('update-card-focus-outer-v2', 'Outer reshare commentary that is definitely over twenty chars.');
root.appendChild(rerendered);
ioCallback([{ isIntersecting: true, target: rerendered }]);
check('CACHE_CLEARED emptied page text cache so re-rendered card re-analyzes', analyzedUrns.includes('update-card-focus-outer-v2'));
rerendered.remove();

// SETTINGS_CHANGED: inner reshare still skipped, unchanged visible LARP post keeps its settled stamp
analyzedUrns.length = 0;
runtimeListener({ type: 'SETTINGS_CHANGED', settings: { enabled: true, showGenuine: false, sensitivity: 2.0 } });
check('SETTINGS_CHANGED rescans outer post but never inner reshare', analyzedUrns.length === 1 && analyzedUrns[0] === 'update-card-focus-outer');
const stampAfterSettings = outerReshare.querySelectorAll('.larp-badge').find((b) => b.classList.contains('larp-stamp'));
check('SETTINGS_CHANGED preserves settled stamp when verdict stays shown', stampAfterSettings === initialStamp);

// Off-screen post: when scrolled into view after SETTINGS_CHANGED, it evaluates under current settings
currentShow = false;
offscreenPost._top = 100;
offscreenPost._bottom = 300;
ioCallback([{ isIntersecting: true, target: offscreenPost }]);
check('off-screen post is analyzed when scrolled into view', analyzedUrns.includes('update-card-focus-offscreen'));
check('off-screen post respects updated show=false setting', offscreenPost.querySelectorAll('.larp-badge').length === 0);

// Pill placement: clear LinkedIn controls that share the pill's row ----------
currentShow = true;
const pillOf = (card) => card.querySelectorAll('.larp-badge').find((b) => b.dataset.kind === 'verdict' && !b.classList.contains('larp-stamp'));
const rect = (left, top, width, height) => () => ({ left, top, width, height, right: left + width, bottom: top + height });
{
  const card = makePostCard('update-card-focus-follow-row', 'A post whose Follow button shares the top row with the menu.');
  card.getBoundingClientRect = rect(0, 100, 400, 200);
  const follow = makeEl('button');
  follow.getBoundingClientRect = rect(230, 104, 90, 28); // "+ Follow" left of "…" on the top row
  const secondRow = makeEl('button');
  secondRow.getBoundingClientRect = rect(150, 140, 90, 28); // below the pill's row: ignored
  const hidden = makeEl('button');
  hidden.getBoundingClientRect = rect(0, 0, 0, 0);
  card.append(follow, secondRow, hidden);
  root.appendChild(card);
  ioCallback([{ isIntersecting: true, target: card }]);
  const pill = pillOf(card);
  check('pill clears a Follow button on its row', pill?.style.getPropertyValue('--larp-pill-right') === '178px', pill?.style.getPropertyValue('--larp-pill-right'));
  const stamp = card.querySelectorAll('.larp-badge').find((b) => b.classList.contains('larp-stamp'));
  check('stamp follows the pill offset', stamp?.style.getPropertyValue('--larp-pill-right') === '178px');

  follow.getBoundingClientRect = rect(300, 140, 90, 28); // Follow moved to a second row
  intervalFn();
  check('pill re-measures on rescan and falls back to 96px', pill.style.getPropertyValue('--larp-pill-right') === '96px', pill.style.getPropertyValue('--larp-pill-right'));

  // LinkedIn re-renders the card contents in place and drops our pill
  analyzedUrns.length = 0;
  for (const b of card.querySelectorAll('.larp-badge')) b.remove();
  intervalFn();
  check('a pill dropped by a re-render is restored on rescan', Boolean(pillOf(card)));
  check('...without another ANALYZE_POST call', analyzedUrns.length === 0, analyzedUrns.join(','));

  // Pill dropped while the stamp survives: pill must still be restored without re-slamming
  const survivingStamp = card.querySelectorAll('.larp-badge').find((b) => b.classList.contains('larp-stamp'));
  pillOf(card).remove();
  intervalFn();
  check('a pill dropped while its stamp survives is restored', Boolean(pillOf(card)));
  check('...preserving the existing stamp', card.querySelectorAll('.larp-badge').find((b) => b.classList.contains('larp-stamp')) === survivingStamp);

  // Switching provider with same rounded pct refreshes the pill & hover details
  respond = () => ({
    ok: true,
    show: true,
    verdict: { kind: 'larp', label: 'LARP', pct: 80, estimated: true, score: 3.1, source: 'heuristic', details: ['Source: heuristic'] },
  });
  runtimeListener({ type: 'SETTINGS_CHANGED', settings: { enabled: true, showGenuine: false, sensitivity: 1.5, provider: 'mock' } });
  const updatedPill = pillOf(card);
  check('changed verdict source/estimated refreshes pill text', updatedPill?.querySelectorAll('*') !== null && updatedPill?.dataset.sig?.includes('|1|3.1|heuristic'), updatedPill?.dataset.sig);
  respond = null;
  card.remove();
}

// Pure repost (no outer text box) must not steal inner post's text with outer headline
{
  const repost = makeEl('div', { componentkey: 'update-card-focus-repost' });
  repost._top = 100;
  repost._bottom = 300;
  repost.innerText = 'Feed post\nBob Reposter\n• 2nd\nVisionary CEO\n1h\nFollow\nInner post body over twenty chars.';
  const inner = makePostCard('update-card-focus-repost-inner', 'Inner post body over twenty chars.');
  repost.appendChild(inner);
  root.appendChild(repost);
  analyzedUrns.length = 0;
  ioCallback([{ isIntersecting: true, target: repost }]);
  check('pure repost without outer commentary does not mix outer headline with inner text', !analyzedUrns.includes('update-card-focus-repost'));
  repost.remove();
}

// Card seen before its text rendered: retried, not skipped forever ----------
{
  const card = makePostCard('update-card-focus-lazy', '');
  root.appendChild(card);
  analyzedUrns.length = 0;
  ioCallback([{ isIntersecting: true, target: card }]);
  check('textless card is not analyzed yet', !analyzedUrns.includes('update-card-focus-lazy'));
  card.querySelector('[data-testid="expandable-text-box"]').innerText = 'The text arrived a moment after the card shell rendered.';
  intervalFn();
  check('card is analyzed once its text renders', analyzedUrns.includes('update-card-focus-lazy'));
  card.remove();

  const imageOnly = makePostCard('update-card-focus-image-only', '');
  root.appendChild(imageOnly);
  for (let i = 0; i < 8; i++) intervalFn();
  const skippedBefore = window.__larpDebug.skipped;
  intervalFn();
  check('a card that never gets text stops being retried', window.__larpDebug.skipped === skippedBefore);
  imageOnly.remove();
}

// SPA navigation: the Navigation API's navigate event schedules a rescan ----
{
  check('listens for navigate on the Navigation API (no history patch)', typeof navigationListeners.navigate === 'function');
  check('...and not for popstate when the Navigation API exists', !windowListeners.popstate);
  const scansBefore = window.__larpDebug.scans;
  navigationListeners.navigate();
  await delay(600);
  check('a navigate event triggers a rescan', window.__larpDebug.scans > scansBefore);
}

// Promoted cards: SPONSORED comes from the worker, with no "checking" pill ---
{
  const ad = makePostCard('update-card-focus-ad', 'Buy our thing today.');
  ad.innerText = `Feed post\nPromoted\nAcme Corp\nBuy our thing today.`;
  let sawAnalyzingPill = null;
  let sentPromoted = null;
  respond = (post) => {
    sawAnalyzingPill = ad.querySelectorAll('.larp-badge').some((b) => b.dataset.kind === 'analyzing');
    sentPromoted = post.isPromoted;
    return { ok: true, show: true, verdict: { kind: 'sponsored', label: 'SPONSORED', pct: null, score: null, details: [] } };
  };
  root.appendChild(ad);
  analyzedUrns.length = 0;
  ioCallback([{ isIntersecting: true, target: ad }]);
  const pill = pillOf(ad);
  check('promoted card is sent to the worker flagged isPromoted', sentPromoted === true && pill?.dataset.label === 'SPONSORED');
  check('...without a "checking for larp" pill', sawAnalyzingPill === false);
  respond = null;
  ad.remove();
}

// Dropped or failed requests leave the card unmarked so the next scan retries
{
  const card = makePostCard('update-card-focus-dropped', 'A post the worker dropped from its queue while scrolling.');
  root.appendChild(card);
  respond = () => ({ ok: true, verdict: null, show: false, dropped: true });
  analyzedUrns.length = 0;
  ioCallback([{ isIntersecting: true, target: card }]);
  check('a dropped request leaves no pill behind', card.querySelectorAll('.larp-badge').length === 0);
  respond = null;
  intervalFn();
  check('a dropped post that is still visible is requested again', analyzedUrns.filter((u) => u === 'update-card-focus-dropped').length === 2 && Boolean(pillOf(card)));
  card.remove();

  const failing = makePostCard('update-card-focus-failing', 'A post whose request the worker could not answer at all.');
  root.appendChild(failing);
  respond = () => ({ ok: false, error: 'boom' });
  analyzedUrns.length = 0;
  ioCallback([{ isIntersecting: true, target: failing }]);
  respond = null;
  intervalFn();
  check('a failed request is retried on the next scan', analyzedUrns.filter((u) => u === 'update-card-focus-failing').length === 2 && Boolean(pillOf(failing)));
  failing.remove();
}

// Badge accessibility: click / Enter / Space pin the details card -------------
{
  const card = makePostCard('update-card-focus-a11y', 'A post whose pill is opened by keyboard and by touch.');
  root.appendChild(card);
  ioCallback([{ isIntersecting: true, target: card }]);
  const pill = pillOf(card);
  const detailsCard = () => main._children.find((c) => c.classList.contains('larp-card'));
  check('pill starts collapsed', pill.getAttribute('aria-expanded') === 'false' && pill.getAttribute('aria-controls') === 'larp-detector-card');

  const enter = pill.dispatch('keydown', { key: 'Enter' });
  check('Enter opens the details card', Boolean(detailsCard()) && pill.getAttribute('aria-expanded') === 'true');
  check('...linked by aria-describedby', pill.getAttribute('aria-describedby') === 'larp-detector-card' && detailsCard()?.id === 'larp-detector-card');
  check('...and the key press does not reach LinkedIn', enter.defaultPrevented && enter.propagationStopped);
  pill.dispatch('mouseleave');
  check('a pinned card survives mouseleave', Boolean(detailsCard()));
  pill.dispatch('keydown', { key: 'Escape' });
  check('Escape closes it', !detailsCard() && pill.getAttribute('aria-expanded') === 'false' && pill.getAttribute('aria-describedby') === null);

  // Touch: a tap fires mouseenter then click; a second tap closes.
  pill.dispatch('mouseenter');
  const click = pill.dispatch('click');
  check('a tap pins the card open', Boolean(detailsCard()) && pill.getAttribute('aria-expanded') === 'true');
  check('...without opening the post underneath', click.defaultPrevented && click.propagationStopped);
  pill.dispatch('click');
  check('a second tap closes it', !detailsCard());

  pill.dispatch('keydown', { key: ' ' });
  check('Space opens it too', Boolean(detailsCard()));
  documentListeners.pointerdown({ target: detailsCard() });
  check('a press inside a pinned card keeps it open (allows copying)', Boolean(detailsCard()));
  documentListeners.keydown({ key: 'Escape' });
  check('document Escape closes a pinned card even without pill focus', !detailsCard());

  pill.dispatch('keydown', { key: ' ' });
  documentListeners.pointerdown({ target: main });
  check('a press elsewhere closes a pinned card', !detailsCard());
  card.remove();
}

// Hidden tab pauses periodic scan; returning to visible restarts it ----------
{
  document.hidden = true;
  documentListeners.visibilitychange?.();
  check('hidden tab stops the periodic scan', activeIntervals.size === 0);
  document.hidden = false;
  documentListeners.visibilitychange?.();
  check('visible tab restarts the periodic scan', activeIntervals.size === 1);
}

// Disabling removes .larp-post-anchor from cards ------------------------------
{
  runtimeListener({ type: 'SETTINGS_CHANGED', settings: { enabled: false, showGenuine: false, sensitivity: 1.5 } });
  check('disabling removes larp-post-anchor class from cards', !outerReshare.classList.contains('larp-post-anchor'));
  runtimeListener({ type: 'SETTINGS_CHANGED', settings: { enabled: true, showGenuine: false, sensitivity: 1.5 } });
}

// Page without posts (messaging, settings…): the periodic scan stops
outerReshare.remove();
offscreenPost.remove();
intervalFn();
check('periodic scan stops on a page with no posts', activeIntervals.size === 0);

// Posts appear again (SPA navigation back to the feed): the mutation observer restarts it
root.appendChild(outerReshare);
mutationCallback([{ addedNodes: [outerReshare] }]);
await delay(300);
check('periodic scan restarts when posts appear', activeIntervals.size === 1);

globalThis.window.__larpTeardown?.();
check('teardown stops the periodic scan', activeIntervals.size === 0);
windowListeners.pageshow?.();
check('pageshow after teardown does not restart the scan', activeIntervals.size === 0);

console.log(failures === 0 ? '\nAll content-script tests passed.' : `\n${failures} content-script test(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
