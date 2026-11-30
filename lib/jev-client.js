/**
 * Provider adapter for the judgment call.
 *
 * Providers:
 *   typesafe        — Jev direct. POST /v1/systemone, native schema.
 *                     https://api.typesafe.ai
 *   openrouter      — Jev via OpenRouter's alpha Decisions API
 *                     (POST /api/alpha/decisions, verified Sep 19 2026).
 *                     Same {model, state, questions} body, same answers shape.
 *                     Note: chat completions do NOT work with Jev — it only
 *                     speaks the Decisions router.
 *   openrouter-chat — Emulation fallback for accounts without Decisions access:
 *                     a cheap chat model answers the same question set in
 *                     structured JSON, mapped back into Jev's answer shape.
 *   mock            — handled in the service worker; heuristics, no network.
 */

import { buildQuestions } from './questions.js';

export class JevError extends Error {
  constructor(message, status = 0, { retryAfterMs = 0 } = {}) {
    super(message);
    this.name = 'JevError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export const DEFAULT_MODELS = {
  typesafe: 'jev-latest',
  openrouter: 'typesafe/jev-1.13',
  'openrouter-chat': 'deepseek/deepseek-v4-flash',
};

const ENDPOINTS = {
  typesafe: 'https://api.typesafe.ai/v1/systemone',
  openrouter: 'https://openrouter.ai/api/alpha/decisions',
  'openrouter-chat': 'https://openrouter.ai/api/v1/chat/completions',
};

const RETRYABLE = new Set([429, 529, 500, 502, 503, 504]);
/** Don't retry a 429 in-place if the server asks us to wait longer than this; let the circuit breaker cool down. */
const MAX_RETRY_AFTER_MS = 2000;

/** The API key belonging to the currently selected provider. */
export function providerApiKey(settings) {
  const provider = settings.provider || 'typesafe';
  if (provider === 'openrouter' || provider === 'openrouter-chat') {
    return settings.openrouterApiKey || '';
  }
  return settings.apiKey || '';
}

/**
 * Guard against a model ID leaking across providers (e.g. `jev-latest` sent to
 * OpenRouter, or an OpenRouter `org/model` slug sent to TypeSafe).
 */
export function resolveModel(provider, model) {
  const fallback = DEFAULT_MODELS[provider] || '';
  const m = String(model || '').trim();
  if (!m) return fallback;
  const isOpenRouter = provider === 'openrouter' || provider === 'openrouter-chat';
  if (isOpenRouter && !m.includes('/')) return fallback;
  if (!isOpenRouter && m.includes('/')) return fallback;
  return m;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Retry-After in ms (seconds or an HTTP date); 0 when absent or unparseable. */
function retryAfterMs(res) {
  const value = res.headers?.get?.('retry-after');
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

/**
 * POST and read the whole body under one timeout. The body is read before the
 * timer is cleared: a server that sends headers and then stalls would
 * otherwise hang the read forever and hold one of the worker's queue slots.
 * Resolves to the body text. Exported for tests.
 */
export async function fetchWithRetry(url, options, { retries = 2, timeoutMs = 8000 } = {}) {
  let lastError;
  let maxRetryAfterMs = 0;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let waitMs = 0;
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      if (res.ok) return await res.text();
      const body = await res.text().catch(() => '');
      const ra = retryAfterMs(res);
      maxRetryAfterMs = Math.max(maxRetryAfterMs, ra);
      lastError = new JevError(
        `HTTP ${res.status}${body ? `: ${body.slice(0, 300)}` : ''}`,
        res.status,
        { retryAfterMs: maxRetryAfterMs }
      );
      if (!RETRYABLE.has(res.status)) throw lastError;
      if (res.status === 429 && ra > MAX_RETRY_AFTER_MS) throw lastError;
      waitMs = ra;
    } catch (err) {
      if (err instanceof JevError && (!RETRYABLE.has(err.status) || (err.status === 429 && err.retryAfterMs > MAX_RETRY_AFTER_MS))) {
        throw err;
      }
      lastError = err.name === 'AbortError' || controller.signal.aborted ? new JevError(`Timed out after ${timeoutMs}ms`) : err;
    } finally {
      clearTimeout(timer);
    }
    if (attempt < retries) await sleep(Math.max(waitMs, 600 * 2 ** attempt + Math.random() * 300));
  }
  throw lastError;
}

function parseJsonBody(text, what) {
  try {
    return JSON.parse(text);
  } catch {
    throw new JevError(`${what} was not valid JSON`);
  }
}

/**
 * @param {{post_text: string, author_headline: string}} state
 * @param {object} settings  { provider, apiKey, openrouterApiKey, model }
 * @returns {Promise<{answers: object, model: string, usage: object}>}
 */
export async function callJev(state, settings) {
  const provider = settings.provider || 'typesafe';
  const apiKey = providerApiKey(settings);

  if (!apiKey) {
    const label = provider.startsWith('openrouter') ? 'OpenRouter' : 'TypeSafe';
    throw new JevError(`No ${label} API key set. Add one in the extension options (or use mock mode).`);
  }

  if (provider === 'openrouter') {
    return callOpenRouterDecisions(state, settings, apiKey);
  }

  if (provider === 'openrouter-chat') {
    return callOpenRouterChat(state, settings, apiKey);
  }

  if (provider !== 'typesafe') throw new JevError(`Unknown provider: ${provider}`);

  const body = {
    model: resolveModel('typesafe', settings.model),
    state,
    questions: buildQuestions(),
  };

  const text = await fetchWithRetry(ENDPOINTS.typesafe, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  const json = parseJsonBody(text, 'Response');
  if (!json?.answers) throw new JevError('Response contained no `answers` object');
  return { answers: json.answers, model: json.model ?? body.model, usage: json.usage ?? {} };
}

// ---------------------------------------------------------------------------
// OpenRouter — Jev via the alpha Decisions API
// ---------------------------------------------------------------------------

async function callOpenRouterDecisions(state, settings, apiKey) {
  const body = {
    model: resolveModel('openrouter', settings.model),
    state,
    questions: buildQuestions(),
  };

  const text = await fetchWithRetry(
    ENDPOINTS.openrouter,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'X-Title': 'LARP Detector',
      },
      body: JSON.stringify(body),
    },
    { timeoutMs: 15000 }
  );

  const json = parseJsonBody(text, 'OpenRouter Decisions response');
  if (!json?.answers) {
    throw new JevError('OpenRouter Decisions response contained no `answers` object');
  }
  return { answers: json.answers, model: json.model ?? body.model, usage: json.usage ?? {} };
}

// ---------------------------------------------------------------------------
// OpenRouter — chat-model emulation (fallback for keys without Decisions access)
// ---------------------------------------------------------------------------

function describeQuestions(questions) {
  const lines = ['Questions to answer about the post:'];
  for (const [id, q] of Object.entries(questions)) {
    lines.push(`\n## ${id} (${q.type})`);
    lines.push(q.instructions);
    if (q.criteria && Array.isArray(q.criteria)) {
      lines.push('Scale, from low to high:');
      q.criteria.forEach((c, i) => lines.push(`  ${i} = ${c}`));
    } else if (q.criteria) {
      lines.push('Options:');
      for (const [key, desc] of Object.entries(q.criteria)) {
        lines.push(`  ${key} = ${desc ?? 'none of the above'}`);
      }
    }
  }
  return lines.join('\n');
}

/** JSON schema for strict structured output, derived from the taxonomy. */
function buildSchema(questions) {
  const properties = {};
  const required = [];
  for (const [id, q] of Object.entries(questions)) {
    if (q.type === 'noul') {
      properties[id] = {
        type: 'number',
        minimum: 0,
        maximum: 1,
        description: 'Probability the answer is yes (0 = no, 1 = yes)',
      };
    } else if (q.type === 'choice') {
      properties[id] = { type: 'string', enum: Object.keys(q.criteria) };
    } else {
      properties[id] = {
        type: 'number',
        minimum: 0,
        maximum: q.criteria.length - 1,
        description: 'Position on the scale',
      };
    }
    required.push(id);
  }

  return {
    name: 'larp_verdict',
    strict: true,
    schema: { type: 'object', properties, required, additionalProperties: false },
  };
}

function buildMessages(state) {
  const questions = buildQuestions();
  const system = [
    'You classify LinkedIn posts for LARP — identity performance: the author playing the character of visionary executive, elite expert, or thought leader instead of showing real work.',
    'Answer every question about the post in the provided state. Noul answers are numbers from 0 to 1 (probability the answer is yes). Choice answers are exactly one option key. Score answers are a number on the defined scale.',
    'Judge only what the text shows. Do not invent context about the author.',
    describeQuestions(questions),
    'Respond with one JSON object containing a field for every question id above.',
  ].join('\n\n');

  return {
    questions,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: `Post state:\n${JSON.stringify(state, null, 2)}` },
    ],
    schema: buildSchema(questions),
  };
}

function parseLlmJson(content) {
  const text = String(content || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  return JSON.parse(text);
}

/** A finite number (or numeric string); NaN for anything else, including '' and null. */
function toNumber(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '') return Number(v);
  return NaN;
}

const clampNum = (v, min, max) => Math.max(min, Math.min(max, v));

/**
 * Map the LLM's flat JSON into Jev's typed answer shape. Exported for tests.
 *
 * Throws when any numeric answer is missing or non-numeric. Reading those as 0
 * would make an empty or truncated reply look like a confident REAL post
 * (every LARP signal at zero), and on the json_object path nothing else
 * enforces the schema. Throwing sends the post to the heuristic fallback.
 */
export function mapLlmAnswers(llm, questions = buildQuestions()) {
  if (!llm || typeof llm !== 'object' || Array.isArray(llm)) {
    throw new JevError('Chat model answer was not a JSON object');
  }
  const answers = {};
  const invalid = [];
  for (const [id, q] of Object.entries(questions)) {
    const value = llm[id];
    if (q.type === 'noul') {
      const n = toNumber(value);
      if (!Number.isFinite(n)) invalid.push(id);
      else answers[id] = { type: 'noul', noul: clampNum(n, 0, 1) };
    } else if (q.type === 'choice') {
      const options = Object.keys(q.criteria);
      const choice = options.includes(value) ? value : options.includes('other') ? 'other' : options[0];
      const confidence = 0.75;
      answers[id] = { type: 'choice', choice, probabilities: { [choice]: confidence }, confidence };
    } else {
      const n = toNumber(value);
      if (!Number.isFinite(n)) {
        invalid.push(id);
        continue;
      }
      answers[id] = {
        type: 'score',
        score: clampNum(n, 0, q.criteria.length - 1),
        legend: Object.fromEntries(q.criteria.map((c, i) => [String(i), c])),
        probabilities: {},
        confidence: 0.7,
      };
    }
  }
  if (invalid.length) {
    const more = invalid.length > 5 ? ` and ${invalid.length - 5} more` : '';
    throw new JevError(`Chat model answer missing or non-numeric: ${invalid.slice(0, 5).join(', ')}${more}`);
  }
  return answers;
}

/** Models that refused json_schema during this worker lifetime; skip the failing round-trip next time. */
const jsonObjectOnlyModels = new Set();

async function callOpenRouterChat(state, settings, apiKey) {
  const model = resolveModel('openrouter-chat', settings.model);
  const { messages, schema, questions } = buildMessages(state);

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    'X-Title': 'LARP Detector',
  };

  const post = (responseFormat) =>
    fetchWithRetry(
      ENDPOINTS['openrouter-chat'],
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, messages, response_format: responseFormat }),
      },
      { timeoutMs: 20000 }
    );

  let text;
  if (jsonObjectOnlyModels.has(model)) {
    text = await post({ type: 'json_object' });
  } else {
    try {
      text = await post({ type: 'json_schema', json_schema: schema });
    } catch (err) {
      // Some models on OpenRouter don't accept json_schema — retry in JSON mode.
      if (
        err instanceof JevError &&
        (err.status === 400 || err.status === 422) &&
        /response_format|json_schema|structured|schema/i.test(err.message)
      ) {
        jsonObjectOnlyModels.add(model);
        text = await post({ type: 'json_object' });
      } else {
        throw err;
      }
    }
  }

  const json = parseJsonBody(text, 'OpenRouter response');
  const content = json?.choices?.[0]?.message?.content;
  if (!content) throw new JevError('OpenRouter response contained no message content');

  let parsed;
  try {
    parsed = parseLlmJson(content);
  } catch {
    throw new JevError(`OpenRouter model returned unparseable JSON: ${String(content).slice(0, 200)}`);
  }

  return {
    answers: mapLlmAnswers(parsed, questions),
    model: json.model ?? model,
    usage: json.usage ?? {},
  };
}
