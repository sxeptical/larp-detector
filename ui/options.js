/** LARP Detector — options page. */

import { DEFAULT_MODELS, resolveModel } from '../lib/jev-client.js';

const $ = (id) => document.getElementById(id);

function send(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (res) => {
      if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
      else resolve(res);
    });
  });
}

function applyProviderVisibility() {
  const provider = $('provider').value;
  const isOpenRouter = provider.startsWith('openrouter');
  $('key-typesafe').hidden = provider !== 'typesafe';
  $('key-openrouter').hidden = !isOpenRouter;
  $('model-field').hidden = provider === 'mock';
  $('model').placeholder = DEFAULT_MODELS[provider] || '';

  const typed = $('model').value.trim();
  const resolved = resolveModel(provider, typed);
  if (typed && resolved !== typed) {
    $('model-hint').textContent = `"${typed}" isn't valid for this provider — using ${resolved} instead. Clear or replace it to override.`;
    return;
  }

  $('model-hint').textContent = isOpenRouter
    ? provider === 'openrouter'
      ? `Leave empty for ${DEFAULT_MODELS.openrouter}. Any model the Decisions router serves works.`
      : 'Leave empty for the default. Any OpenRouter chat model with structured output works, e.g. openai/gpt-5-nano.'
    : "Leave empty for the default. Pin the versioned ID (e.g. jev-1.13.0) once you've tuned the sensitivity.";
}

// Keys come from a separate message (the worker only serves it to extension
// pages). Until they've loaded, saving must not send the empty fields — that
// would overwrite the stored keys.
let secretsLoaded = false;
let saveDebounce = null;
let statusTimer = null;

function showSaveStatus(text, ok = true) {
  const el = $('save-status');
  el.textContent = text;
  el.className = ok ? 'save-status' : 'save-status save-status--bad';
  clearTimeout(statusTimer);
  if (ok && text) {
    statusTimer = setTimeout(() => {
      el.textContent = '';
    }, 2000);
  }
}

async function load() {
  const [{ ok, settings }, secretsRes] = await Promise.all([
    send({ type: 'GET_SETTINGS' }),
    send({ type: 'GET_SECRETS' }),
  ]);
  if (!ok) return;
  $('provider').value = settings.provider;
  $('model').value = settings.model || '';
  if (secretsRes?.ok) {
    $('apiKey').value = secretsRes.secrets.apiKey || '';
    $('openrouterApiKey').value = secretsRes.secrets.openrouterApiKey || '';
    secretsLoaded = true;
  }
  applyProviderVisibility();
}

async function save() {
  clearTimeout(saveDebounce);
  saveDebounce = null;
  const patch = { provider: $('provider').value, model: $('model').value.trim() };
  if (secretsLoaded) {
    patch.apiKey = $('apiKey').value.trim();
    patch.openrouterApiKey = $('openrouterApiKey').value.trim();
  }
  const res = await send({ type: 'SET_SETTINGS', patch });
  if (res?.ok) showSaveStatus('Saved');
  else showSaveStatus(`Save failed${res?.error ? `: ${res.error}` : ''}`, false);
  return res;
}

function scheduleSave() {
  clearTimeout(saveDebounce);
  saveDebounce = setTimeout(save, 350);
}

$('provider').addEventListener('change', () => {
  applyProviderVisibility();
  save();
});
for (const id of ['apiKey', 'openrouterApiKey', 'model']) {
  $(id).addEventListener('input', () => {
    if (id === 'model') applyProviderVisibility();
    scheduleSave();
  });
  $(id).addEventListener('change', save);
}

for (const btn of document.querySelectorAll('.reveal')) {
  btn.addEventListener('click', () => {
    const input = $(btn.dataset.target);
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    btn.textContent = showing ? 'show' : 'hide';
  });
}

$('test').addEventListener('click', async () => {
  const box = $('test-result');
  box.hidden = false;
  box.className = 'result';
  box.textContent = 'Running…';
  await save();

  const res = await send({ type: 'TEST_PROVIDER' });
  if (!res?.ok) {
    box.classList.add('result--bad');
    box.textContent = `failed — ${res?.error || 'Unknown error'}`;
    return;
  }

  const v = res.verdict;
  // The worker answers with a heuristic verdict when the provider call fails;
  // that is a failed test, not a pass.
  box.classList.add(res.error ? 'result--bad' : 'result--ok');
  const lines = [
    res.error ? `failed — ${res.error}` : `ok — provider responded in ${res.latencyMs}ms`,
    `source:  ${res.source}`,
    `model:   ${res.model || '—'}`,
  ];
  if (res.error) lines.push('', 'Heuristic preview (what badges show until the provider recovers):');
  if (v) {
    lines.push('', `${v.label} · ${v.pct ?? '?'}%  (intensity ${v.score ?? '?'} / 4)`, ...v.details);
  }
  box.textContent = lines.join('\n');
});

$('clear').addEventListener('click', async () => {
  await send({ type: 'CLEAR_CACHE' });
  $('clear-status').textContent = 'cache cleared';
  setTimeout(() => ($('clear-status').textContent = ''), 2500);
});

load();
