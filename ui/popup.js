/** LARP Detector — popup logic. Talks to the service worker for all state. */

const $ = (id) => document.getElementById(id);

function send(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (res) => {
      if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
      else resolve(res);
    });
  });
}

async function refresh() {
  const [{ ok: sOk, settings }, { ok: stOk, stats }] = await Promise.all([
    send({ type: 'GET_SETTINGS' }),
    send({ type: 'GET_STATS' }),
  ]);

  if (sOk) {
    $('enabled').checked = settings.enabled;
    $('sensitivity').value = settings.sensitivity;
    $('sensitivity-value').textContent = Number(settings.sensitivity).toFixed(1);
    $('showGenuine').checked = Boolean(settings.showGenuine);
    $('provider').value = settings.provider;
    const keyEl = $('key-status');
    const hasProviderKey = settings.provider.startsWith('openrouter')
      ? settings.hasOpenrouterApiKey
      : settings.hasApiKey;
    if (hasProviderKey) {
      keyEl.textContent = 'key: set';
      keyEl.className = 'status status--ok';
    } else {
      keyEl.textContent =
        settings.provider === 'mock' ? 'no key needed in mock mode' : 'key: not set — add it in Options';
      keyEl.className = settings.provider === 'mock' ? 'status' : 'status status--bad';
    }
  }

  if (stOk) {
    $('stat-cache').textContent = stats.cacheSize ?? 0;
    $('stat-model').textContent = stats.lastModel ? `model: ${stats.lastModel}` : 'model: —';
    showHealth(stats.health);
  }
}

/** The last provider failure, if any — the worker keeps it across sleeps. */
function showHealth(health) {
  const el = $('provider-error');
  el.hidden = !health;
  if (!health) return;
  const until = health.open
    ? ` Using heuristics until ${new Date(health.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`
    : ' Badges fell back to heuristics.';
  el.textContent = `${health.message.replace(/\.$/, '')}.${until}`;
  el.title = health.detail || '';
}

function patch(patchObj) {
  return send({ type: 'SET_SETTINGS', patch: patchObj });
}

$('enabled').addEventListener('change', (e) => patch({ enabled: e.target.checked }));
$('showGenuine').addEventListener('change', (e) => patch({ showGenuine: e.target.checked }));
// Label follows the drag; the setting is saved once, on release. Each save
// makes every LinkedIn tab rescan its visible posts.
$('sensitivity').addEventListener('input', (e) => {
  $('sensitivity-value').textContent = Number(e.target.value).toFixed(1);
});
$('sensitivity').addEventListener('change', (e) => patch({ sensitivity: Number(e.target.value) }));
$('provider').addEventListener('change', (e) => {
  patch({ provider: e.target.value }).then(refresh);
});
$('options').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('clear').addEventListener('click', async () => {
  const btn = $('clear');
  await send({ type: 'CLEAR_CACHE' });
  await refresh();
  btn.textContent = 'Cleared';
  setTimeout(() => {
    btn.textContent = 'Clear cache';
  }, 1500);
});

// Firefox MV3 treats content-script hosts as optional: until the user allows
// linkedin.com, the content script never injects and no badges appear.
const LINKEDIN = { origins: ['https://www.linkedin.com/*'] };

async function checkAccess() {
  if (!chrome.permissions?.contains) return;
  const granted = await chrome.permissions.contains(LINKEDIN).catch(() => true);
  $('access').hidden = granted;
}

// Must stay synchronous up to request(): it needs the click's user gesture.
$('grant').addEventListener('click', () => {
  chrome.permissions.request(LINKEDIN).then(checkAccess, checkAccess);
});

refresh();
checkAccess();
