/**
 * Unit tests for the provider adapter, against a mocked fetch:
 *
 *   node dev/test-jev-client.mjs
 *
 *  - a chat-model answer with missing or non-numeric fields throws instead of
 *    reading as zeros (which composed to "REAL 95%")
 *  - the same holds on the json_object fallback path, where no schema is enforced
 *  - the fetch timeout covers the response body, not just the headers
 *  - Retry-After on a 429 is carried on the error for the circuit breaker
 */

import { JevError, callJev, fetchWithRetry, mapLlmAnswers } from '../lib/jev-client.js';
import { REQUIRED_NOULS } from '../lib/questions.js';

let failures = 0;
function check(name, condition, extra = '') {
  if (!condition) failures++;
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${extra ? `  — ${extra}` : ''}`);
}

async function rejection(promiseOrFn) {
  try {
    await (typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn);
    return null;
  } catch (err) {
    return err;
  }
}

const fullAnswer = () => ({ ...Object.fromEntries(REQUIRED_NOULS.map((id) => [id, 0.2])), larp_intensity: 2 });

// --- mapLlmAnswers ------------------------------------------------------------
{
  const empty = await rejection(() => mapLlmAnswers({}));
  check('an empty answer throws', empty instanceof JevError && /work_shown.* and \d+ more$/.test(empty.message), empty?.message);

  const partial = fullAnswer();
  delete partial.work_shown;
  partial.image_crafted = 'high';
  const err = await rejection(() => mapLlmAnswers(partial));
  check('missing and non-numeric fields are named', /work_shown/.test(err?.message) && /image_crafted/.test(err?.message), err?.message);

  check('null is not read as 0', (await rejection(() => mapLlmAnswers({ ...fullAnswer(), stat_farming: null }))) instanceof JevError);
  check('a non-object answer throws', (await rejection(() => mapLlmAnswers([1, 2]))) instanceof JevError);

  const mapped = mapLlmAnswers({ ...fullAnswer(), work_shown: '0.9', grandiose_claims: 7, larp_intensity: 9 });
  check('numeric strings are accepted', mapped.work_shown.noul === 0.9);
  check('out-of-range values are clamped', mapped.grandiose_claims.noul === 1 && mapped.larp_intensity.score === 4);
}

// --- callJev, chat provider: both response_format paths -----------------------
const CHAT_SETTINGS = { provider: 'openrouter-chat', openrouterApiKey: 'sk-or-test', model: '' };
const STATE = { post_text: 'A post.', author_headline: '' };
const chatReply = (content) => new Response(JSON.stringify({ model: 'm', choices: [{ message: { content: JSON.stringify(content) } }] }));
{
  globalThis.fetch = async () => chatReply({});
  const err = await rejection(callJev(STATE, CHAT_SETTINGS));
  check('json_schema path: an empty reply fails the call (→ heuristic fallback)', err instanceof JevError, err?.message);

  const formats = [];
  globalThis.fetch = async (url, opts) => {
    const { response_format } = JSON.parse(opts.body);
    formats.push(response_format.type);
    if (response_format.type === 'json_schema') {
      return new Response('response_format json_schema is not supported by this model', { status: 400 });
    }
    return chatReply({ work_shown: 0.1 }); // JSON mode: nothing enforces the schema
  };
  const fallbackErr = await rejection(callJev(STATE, CHAT_SETTINGS));
  check('json_object path is taken when json_schema is refused', formats.join(',') === 'json_schema,json_object', formats.join(','));
  check('json_object path: an incomplete reply fails the call', fallbackErr instanceof JevError && /missing or non-numeric/.test(fallbackErr.message), fallbackErr?.message);

  globalThis.fetch = async () => chatReply(fullAnswer());
  const ok = await callJev(STATE, CHAT_SETTINGS);
  check('a complete reply maps to answers', ok.answers.larp_intensity.score === 2 && ok.answers.work_shown.noul === 0.2);

  // A model that refuses json_schema is remembered so later calls skip the failing 400/422
  const seenFormats = [];
  globalThis.fetch = async (url, opts) => {
    const { response_format } = JSON.parse(opts.body);
    seenFormats.push(response_format.type);
    if (response_format.type === 'json_schema') {
      return new Response('schema not supported', { status: 422 });
    }
    return chatReply(fullAnswer());
  };
  const legacyModelSettings = { ...CHAT_SETTINGS, model: 'vendor/legacy-json-only' };
  await callJev(STATE, legacyModelSettings);
  await callJev(STATE, legacyModelSettings);
  check('json_schema refusal is cached per model', seenFormats.join(',') === 'json_schema,json_object,json_object', seenFormats.join(','));
}

// --- fetchWithRetry -----------------------------------------------------------
{
  // Headers arrive, then the body stalls until the request is aborted.
  globalThis.fetch = async (url, opts) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"answers":'));
          opts.signal.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
        },
      }),
      { status: 200 }
    );
  const started = Date.now();
  const err = await rejection(fetchWithRetry('https://example.test', {}, { retries: 0, timeoutMs: 50 }));
  check('a stalled body times out', err instanceof JevError && /Timed out/.test(err.message), err?.message);
  check('...within the timeout, not never', Date.now() - started < 1000, `${Date.now() - started}ms`);

  let limitedCalls = 0;
  globalThis.fetch = async () => {
    limitedCalls++;
    return new Response('slow down', { status: 429, headers: { 'retry-after': '120' } });
  };
  const limited = await rejection(fetchWithRetry('https://example.test', {}));
  check('a 429 carries Retry-After', limited?.status === 429 && limited.retryAfterMs === 120_000, `${limited?.status} ${limited?.retryAfterMs}`);
  check('a 429 with long Retry-After is not retried in place', limitedCalls === 1, `calls=${limitedCalls}`);

  globalThis.fetch = async () => new Response('bad key', { status: 401 });
  let calls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    calls++;
    return realFetch(...args);
  };
  const unauthorized = await rejection(fetchWithRetry('https://example.test', {}));
  check('a 401 is not retried', unauthorized?.status === 401 && calls === 1, `calls=${calls}`);
}

console.log(failures === 0 ? '\nAll jev-client tests passed.' : `\n${failures} jev-client test(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
